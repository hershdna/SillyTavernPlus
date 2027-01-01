const MODULE_BUTTON_ID = 'stplus-branching-chats-button';
const WINDOW_ID = 'stplus-branching-chats-window';
const METADATA_KEY = 'stplusBranchingChats';
const GRAPH_BACKUP_STORAGE_PREFIX = 'stplus-branching-backup:';
const NODE_ID_FIELD = 'stplusBranchingNodeId';
const SCHEMA_VERSION = 5;
const SIDECAR_SCHEMA_VERSION = 1;
const SYNC_DELAY = 80;
const SWIPE_SYNC_DELAY = 500;
const NATIVE_AUTO_SCROLL_SETTING = 'auto_scroll_chat_to_bottom';
const PERSIST_DELAY = 350;
const CHAT_STATE_POLL_INTERVAL = 100;
const CHAT_STATE_IDLE_INTERVAL = 2000;
const MIN_TREE_ZOOM = 0.15;
const MAX_TREE_ZOOM = 3;
const TREE_NODE_SIZE = 44;
let context = null;
let settings = null;
let panel = null;
let graph = null;
let loadedChatKey = null;
let lastChatSignature = '';
let lastEndpointSnapshot;
let selectedNodeId = null;
let syncTimer = null;
let syncFrame = 0;
let queuedSyncForce = false;
let persistTimer = null;
let listenersBound = false;
let generationActive = false;
let nativeGenerationUiSettling = false;
let newChatPending = false;
let reloadChatPending = false;
let pendingSelectionNodeId = null;
let reloadTargetChatKey = null;
let chatLoadPending = false;
let loadedChatEventKey = null;
let loadedChatRawKey = null;
let reopenAfterChatLoad = false;
let jumpInProgress = false;
let persistRevision = 0;
let graphWriteSequence = 0;
let persistQueue = Promise.resolve();
let chatStateWatcher = null;
let chatStateWatcherStopTimer = null;
let observedChatIdentity = null;
let observedChatState = '';
let chatDomWatcher = null;
let chatDomSyncTimer = null;
let settledSwipeControlRefreshTimers = [];
let swipeReadyObserver = null;
// CHAT_CHANGED/CHAT_LOADED are the authoritative lifecycle signals. Keep
// the filename they report separately from the context snapshot because
// Connection Manager profile application can briefly leave getContext()
// one step behind the chat loader.
let lifecycleChatKey = null;
let pendingLifecycleChatKey = null;
let pendingLifecycleChatKeyUntil = 0;
let treeZoom = 1;
let treePanX = 0;
let treePanY = 0;
let treeViewInitialized = false;
let centerActiveNodePending = false;
const treeViewStates = new Map();
let centerActiveNodeFrame = 0;
let treePanState = null;
let deletionSyncPending = false;
let deletedSwipeSlotsPending = [];
let nativeSwipeReconcileTimer = null;
let scrollRestoreSequence = 0;
let nativeAutoScrollLock = null;
let nativeSwipeScrollLockHeld = false;
let deferredBranchScrollLocks = 0;
let pendingBranchGenerationScrollAnchor = null;
let graphHydration = null;
const objectIdentityTokens = new WeakMap();
let nextObjectIdentityToken = 1;

// Lifecycle events can arrive in bursts (for example CHAT_LOADED followed by
// CHAT_CHANGED and a series of DOM commits). Preserve the immediate paths
// used by navigation/deletion, but coalesce ordinary refresh requests into a
// single settled-frame reconciliation.
function scheduleGraphSync(force = true, delay = 0) {
    queuedSyncForce ||= force;
    const run = () => {
        syncTimer = null;
        syncFrame = 0;
        const shouldForce = queuedSyncForce;
        queuedSyncForce = false;
        syncGraph(shouldForce);
    };
    if (delay > 0) {
        window.clearTimeout(syncTimer);
        syncTimer = window.setTimeout(run, delay);
        return;
    }
    window.clearTimeout(syncTimer);
    syncTimer = null;
    if (syncFrame) return;
    if (typeof window.requestAnimationFrame === 'function') syncFrame = window.requestAnimationFrame(run);
    else syncTimer = window.setTimeout(run, 0);
}

function armChatStateWatcher(duration = 2500) {
    if (!settings?.branchingChatsEnabled) return;
    startChatStateWatcher();
    window.clearTimeout(chatStateWatcherStopTimer);
    // The DOM/lifecycle listeners are the normal source of truth. Keep the
    // polling fallback awake only while native chat loading can be unsettled;
    // a later relevant event simply extends this short recovery window.
    chatStateWatcherStopTimer = window.setTimeout(() => {
        if (panel?.classList.contains('stplus-branching-window-open')) return;
        const pending = chatStateWatcher;
        chatStateWatcher = null;
        pending?.finish();
    }, duration);
}

function getObjectIdentityToken(value) {
    if (!value || typeof value !== 'object') return 'none';
    let token = objectIdentityTokens.get(value);
    if (!token) {
        token = nextObjectIdentityToken++;
        objectIdentityTokens.set(value, token);
    }
    return String(token);
}

function clearTreeViewport() {
    if (!panel) return;
    panel.querySelector('.stplus-branching-node-layer')?.replaceChildren();
    panel.querySelector('.stplus-branching-edge-layer')?.replaceChildren();
    const previewTitle = panel.querySelector('.stplus-branching-preview-title');
    const previewText = panel.querySelector('.stplus-branching-preview-text');
    const jumpButton = panel.querySelector('[data-action="jump"]');
    const status = panel.querySelector('.stplus-branching-status');
    if (previewTitle) previewTitle.textContent = 'Select a message node';
    if (previewText) previewText.textContent = 'Click a node to preview its message.';
    if (jumpButton instanceof HTMLButtonElement) jumpButton.disabled = true;
    if (status) status.textContent = 'Waiting for the current chat';
}

function applyTreeViewTransform() {
    const canvas = panel?.querySelector('.stplus-branching-tree-canvas');
    if (!(canvas instanceof HTMLElement)) return;
    canvas.style.transform = `translate3d(${treePanX}px, ${treePanY}px, 0) scale(${treeZoom})`;
    const tree = panel?.querySelector('.stplus-branching-tree');
    tree?.classList.toggle('stplus-branching-tree-compact', treeZoom < 0.65);
    tree?.classList.toggle('stplus-branching-tree-overview', treeZoom < 0.34);
    const zoomReadout = panel?.querySelector('.stplus-branching-zoom-readout');
    if (zoomReadout) zoomReadout.textContent = `${Math.round(treeZoom * 100)}%`;
    const chatKey = getChatKey();
    if (chatKey && treeViewInitialized) treeViewStates.set(chatKey, { zoom: treeZoom, panX: treePanX, panY: treePanY });
}

function resetTreeView({ forget = true } = {}) {
    const chatKey = getChatKey();
    if (forget && chatKey) treeViewStates.delete(chatKey);
    treeZoom = 1;
    treePanX = 0;
    treePanY = 0;
    treeViewInitialized = false;
    treePanState = null;
    panel?.querySelector('.stplus-branching-tree')?.classList.remove('stplus-branching-tree-panning');
}

function restoreTreeView() {
    const saved = treeViewStates.get(getChatKey());
    if (!saved) {
        resetTreeView({ forget: false });
        return;
    }
    treeZoom = Math.min(MAX_TREE_ZOOM, Math.max(MIN_TREE_ZOOM, Number(saved.zoom) || 1));
    treePanX = Number(saved.panX) || 0;
    treePanY = Number(saved.panY) || 0;
    treeViewInitialized = true;
    treePanState = null;
}

function getTreeLayoutMetrics(zoom = treeZoom) {
    const compact = zoom < 0.65;
    const overview = zoom < 0.34;
    const visibleNodeSize = overview ? 22 : compact ? 30 : TREE_NODE_SIZE * zoom;
    const nodeSize = compact ? visibleNodeSize / zoom : TREE_NODE_SIZE;
    const screenGap = overview ? 12 : compact ? 18 : 28;
    return {
        compact,
        overview,
        nodeSize,
        nodeRadius: nodeSize / 2,
        nodeFontSize: compact ? 11 / zoom : 16,
        leafSpacing: Math.max(112, (visibleNodeSize + screenGap) / zoom),
        levelSpacing: Math.max(92, (visibleNodeSize + 34) / zoom),
        horizontalPadding: Math.max(32, 28 / zoom),
        verticalPadding: Math.max(28, 24 / zoom),
    };
}

function captureTreeZoomAnchor(tree, focus) {
    const canvas = panel?.querySelector('.stplus-branching-tree-canvas');
    if (!(canvas instanceof HTMLElement)) return null;
    const treeRect = tree.getBoundingClientRect();
    const nodeButtons = [...panel.querySelectorAll('.stplus-branching-node')];
    let closest = null;
    nodeButtons.forEach((node) => {
        if (!(node instanceof HTMLElement)) return;
        const rect = node.getBoundingClientRect();
        const centerX = rect.left - treeRect.left + rect.width / 2;
        const centerY = rect.top - treeRect.top + rect.height / 2;
        const distance = Math.hypot(focus.x - centerX, focus.y - centerY);
        if (!closest || distance < closest.distance) {
            closest = {
                distance,
                nodeId: node.dataset.nodeId,
                relativeX: rect.width ? (focus.x - (rect.left - treeRect.left)) / rect.width : 0.5,
                relativeY: rect.height ? (focus.y - (rect.top - treeRect.top)) / rect.height : 0.5,
            };
        }
    });
    // When the pointer is over a node, anchor to that node rather than to an
    // old world coordinate. Semantic zoom reflows compact nodes, so preserving
    // the old coordinate would visibly push the hovered node away.
    if (closest && closest.distance <= 56 && closest.nodeId) return { type: 'node', ...closest };
    return {
        type: 'canvas',
        relativeX: canvas.offsetWidth ? (focus.x - treePanX) / treeZoom / canvas.offsetWidth : 0.5,
        relativeY: canvas.offsetHeight ? (focus.y - treePanY) / treeZoom / canvas.offsetHeight : 0.5,
    };
}

function applyTreeZoomAnchor(anchor, focus, metrics) {
    const canvas = panel?.querySelector('.stplus-branching-tree-canvas');
    if (!(canvas instanceof HTMLElement) || !anchor) return false;
    let worldX;
    let worldY;
    if (anchor.type === 'node') {
        const node = panel?.querySelector(`.stplus-branching-node[data-node-id="${CSS.escape(anchor.nodeId)}"]`);
        if (!(node instanceof HTMLElement)) return false;
        worldX = Number.parseFloat(node.style.left) + metrics.nodeSize * Math.min(1, Math.max(0, anchor.relativeX));
        worldY = Number.parseFloat(node.style.top) - metrics.nodeRadius + metrics.nodeSize * Math.min(1, Math.max(0, anchor.relativeY));
    } else {
        worldX = canvas.offsetWidth * anchor.relativeX;
        worldY = canvas.offsetHeight * anchor.relativeY;
    }
    if (!Number.isFinite(worldX) || !Number.isFinite(worldY)) return false;
    treePanX = focus.x - worldX * treeZoom;
    treePanY = focus.y - worldY * treeZoom;
    applyTreeViewTransform();
    return true;
}

function setTreeZoom(nextZoom, focus = null) {
    const tree = panel?.querySelector('.stplus-branching-tree');
    if (!(tree instanceof HTMLElement)) return;
    const next = Math.min(MAX_TREE_ZOOM, Math.max(MIN_TREE_ZOOM, nextZoom));
    if (next === treeZoom) return;
    const pointer = focus ?? { x: tree.clientWidth / 2, y: tree.clientHeight / 2 };
    const zoomAnchor = captureTreeZoomAnchor(tree, pointer);
    treeZoom = next;
    treeViewInitialized = true;
    render({ zoomAnchor, zoomFocus: pointer });
}

function fitTreeView() {
    const tree = panel?.querySelector('.stplus-branching-tree');
    const canvas = panel?.querySelector('.stplus-branching-tree-canvas');
    if (!(tree instanceof HTMLElement) || !(canvas instanceof HTMLElement) || !canvas.offsetWidth || !canvas.offsetHeight) return;
    const padding = 28;
    treeZoom = Math.min(MAX_TREE_ZOOM, Math.max(MIN_TREE_ZOOM, Math.min(
        (tree.clientWidth - padding * 2) / canvas.offsetWidth,
        (tree.clientHeight - padding * 2) / canvas.offsetHeight,
    )));
    treePanX = (tree.clientWidth - canvas.offsetWidth * treeZoom) / 2;
    treePanY = (tree.clientHeight - canvas.offsetHeight * treeZoom) / 2;
    treeViewInitialized = true;
    render();
}

function centerTreeView() {
    const tree = panel?.querySelector('.stplus-branching-tree');
    const canvas = panel?.querySelector('.stplus-branching-tree-canvas');
    if (!(tree instanceof HTMLElement) || !(canvas instanceof HTMLElement)) return false;
    if (!tree.clientWidth || !tree.clientHeight || !canvas.offsetWidth || !canvas.offsetHeight) return false;
    treePanX = (tree.clientWidth - canvas.offsetWidth * treeZoom) / 2;
    treePanY = (tree.clientHeight - canvas.offsetHeight * treeZoom) / 2;
    treeViewInitialized = true;
    applyTreeViewTransform();
    return true;
}

function centerActiveNodeView(positions) {
    const tree = panel?.querySelector('.stplus-branching-tree');
    const canvas = panel?.querySelector('.stplus-branching-tree-canvas');
    const activeNode = positions?.get?.(getCurrentNodeId());
    if (!(tree instanceof HTMLElement) || !(canvas instanceof HTMLElement) || !activeNode) {
        return centerTreeView();
    }
    if (!tree.clientWidth || !tree.clientHeight || !canvas.offsetWidth || !canvas.offsetHeight) return false;
    treePanX = tree.clientWidth / 2 - (activeNode.x + getTreeLayoutMetrics().nodeRadius) * treeZoom;
    treePanY = tree.clientHeight / 2 - activeNode.y * treeZoom;
    treeViewInitialized = true;
    applyTreeViewTransform();
    return true;
}

function scheduleActiveNodeCenter() {
    centerActiveNodePending = true;
    if (centerActiveNodeFrame) return;
    let retries = 3;
    const attempt = () => {
        centerActiveNodeFrame = 0;
        if (!panel?.classList.contains('stplus-branching-window-open') || !graph) return;
        render({ centerActiveNode: true });
        if (centerActiveNodePending && retries-- > 0) {
            centerActiveNodeFrame = window.requestAnimationFrame(attempt);
        }
    };
    centerActiveNodeFrame = window.requestAnimationFrame(attempt);
}

function getTreePointerPosition(event, tree) {
    const rect = tree.getBoundingClientRect();
    return { x: event.clientX - rect.left, y: event.clientY - rect.top };
}

function handleTreeWheel(event) {
    if (!(event.currentTarget instanceof HTMLElement)) return;
    const tree = event.currentTarget;
    event.preventDefault();
    event.stopPropagation();
    const pointer = getTreePointerPosition(event, tree);
    setTreeZoom(treeZoom * Math.exp(-event.deltaY * 0.0015), pointer);
}

function handleTreePointerDown(event) {
    if (event.button !== 0 || event.target instanceof Element && event.target.closest('.stplus-branching-node')) return;
    if (!(event.currentTarget instanceof HTMLElement)) return;
    const tree = event.currentTarget;
    treePanState = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        panX: treePanX,
        panY: treePanY,
    };
    tree.setPointerCapture?.(event.pointerId);
    tree.classList.add('stplus-branching-tree-panning');
    event.preventDefault();
    event.stopPropagation();
}

function handleTreePointerMove(event) {
    if (!treePanState || event.pointerId !== treePanState.pointerId) return;
    treePanX = treePanState.panX + event.clientX - treePanState.startX;
    treePanY = treePanState.panY + event.clientY - treePanState.startY;
    treeViewInitialized = true;
    applyTreeViewTransform();
    event.preventDefault();
}

function finishTreePan(event) {
    if (!treePanState || event.pointerId !== treePanState.pointerId) return;
    if (event.currentTarget instanceof HTMLElement) {
        event.currentTarget.releasePointerCapture?.(event.pointerId);
        event.currentTarget.classList.remove('stplus-branching-tree-panning');
    }
    treePanState = null;
}

function isGenerationInProgress() {
    // SillyTavern owns the live UI generation state. `generationActive` is a
    // separate sync fence and can outlive a stopped/aborted request when an
    // API or another extension omits GENERATION_ENDED. Do not let that stale
    // fence disable a visible branch control after the core state is clear.
    return document.body?.dataset.generating === 'true';
}

function isVisibleControl(control) {
    if (!(control instanceof HTMLElement)) return false;
    const style = window.getComputedStyle(control);
    return style.display !== 'none'
        && style.visibility !== 'hidden'
        && style.pointerEvents !== 'none'
        && Number(style.opacity || 1) > 0
        && control.getClientRects().length > 0;
}

function isNativeGenerationUiReady() {
    if (!nativeGenerationUiSettling) return true;
    // A disconnected API hides Send by design; stored branch navigation must
    // remain usable in that state because it never starts a request.
    if (getLiveContext()?.onlineStatus === 'no_connection') {
        nativeGenerationUiSettling = false;
        return true;
    }
    if (!isVisibleControl(document.getElementById?.('send_but'))) return false;
    nativeGenerationUiSettling = false;
    return true;
}

function nativeSwipePending() {
    // Native reserves swipe_id === swipes.length before the animation,
    // MESSAGE_SWIPED and Generate. state() reads the live core binding.
    return context?.swipe?.state?.() === 'swiping';
}

function canInteractWithSwipeControls() {
    return !nativeSwipePending() && !isGenerationInProgress() && isNativeGenerationUiReady();
}

function stopWaitingForSwipeUi() {
    swipeReadyObserver?.disconnect();
    swipeReadyObserver = null;
}

function waitForSwipeUi() {
    if (swipeReadyObserver || !settings?.branchingChatsEnabled) return;
    const send = document.getElementById('send_but');
    swipeReadyObserver = new MutationObserver(() => {
        if (!canInteractWithSwipeControls()) return;
        stopWaitingForSwipeUi();
        scheduleGraphSync(true);
    });
    swipeReadyObserver.observe(document.body, { attributeFilter: ['data-generating'] });
    if (send) swipeReadyObserver.observe(send, { attributeFilter: ['style', 'class', 'hidden'] });
}

function endpointSnapshot(chat) {
    // Late reasoning and swipe metadata can arrive without a text change.
    try { return JSON.stringify(chat.at(-1)); } catch { return null; }
}

function scheduleSettledSwipeControlRefresh() {
    // Several SillyTavern/API paths emit GENERATION_ENDED before the final
    // chat-message container is committed. A one-shot refresh can therefore
    // inspect the truncated branch and never add controls to the new endpoint.
    // Reconcile through the short, bounded DOM-settlement window instead.
    settledSwipeControlRefreshTimers.forEach((timer) => window.clearTimeout(timer));
    settledSwipeControlRefreshTimers = [0, SYNC_DELAY, 240, 600, 1200].map((delay) => window.setTimeout(() => {
        if (!settings?.branchingChatsEnabled || !canInteractWithSwipeControls()) return;
        const endpoint = endpointSnapshot(getChat());
        // A normal sync still checks every swipe and pending deletions and
        // restores controls on replaced rows. Force only for metadata changes.
        scheduleGraphSync(endpoint === null || endpoint !== lastEndpointSnapshot);
    }, delay));
}

function getNativeAutoScrollOwner() {
    const liveContext = getLiveContext();
    const candidates = [
        liveContext?.powerUserSettings,
        liveContext?.power_user,
        liveContext?.settings?.power_user,
        context?.powerUserSettings,
        globalThis.power_user,
        globalThis.SillyTavern?.power_user,
    ];
    return candidates.find((candidate) => candidate
        && typeof candidate === 'object'
        && NATIVE_AUTO_SCROLL_SETTING in candidate) ?? null;
}

function getNativeAutoScrollControl() {
    const control = document.getElementById?.(NATIVE_AUTO_SCROLL_SETTING);
    return typeof HTMLInputElement !== 'undefined'
        && control instanceof HTMLInputElement
        && control.type === 'checkbox'
        ? control
        : null;
}

function beginNativeAutoScrollLock() {
    if (nativeAutoScrollLock) {
        nativeAutoScrollLock.depth += 1;
        return true;
    }
    const owner = getNativeAutoScrollOwner();
    if (owner) {
        const control = getNativeAutoScrollControl();
        const lock = nativeAutoScrollLock = {
            owner,
            previous: owner[NATIVE_AUTO_SCROLL_SETTING],
            depth: 1,
            control,
            userChanged: false,
            suppressControlChange: false,
            onControlChange: null,
        };
        if (control) {
            lock.onControlChange = () => {
                if (!lock.suppressControlChange) lock.userChanged = true;
            };
            control.addEventListener('change', lock.onControlChange);
        }
        // This is intentionally an in-memory change. Do not save it: the
        // user's normal SillyTavern preference must be restored afterward.
        owner[NATIVE_AUTO_SCROLL_SETTING] = false;
        return true;
    }
    // Never use the visible settings checkbox as a fallback. Its input
    // handler queues a real settings save, so a transient jump lock could be
    // persisted as the user's preference after a refresh. On an unsupported
    // legacy context, leave native auto-scroll alone instead.
    return false;
}

function endNativeAutoScrollLock() {
    if (!nativeAutoScrollLock) return;
    nativeAutoScrollLock.depth -= 1;
    if (nativeAutoScrollLock.depth > 0) return;
    const { owner, previous, control, userChanged, onControlChange } = nativeAutoScrollLock;
    if (control && onControlChange) control.removeEventListener('change', onControlChange);
    // If the user changed the setting while the lock was active, respect that
    // explicit change instead of overwriting it with the old value.
    if (!userChanged && owner) {
        owner[NATIVE_AUTO_SCROLL_SETTING] = previous;
        // A different settings action can run while the temporary in-memory
        // lock is held. Save the restored value as the final state so that
        // action cannot persist the transient false value.
        getLiveContext()?.saveSettingsDebounced?.();
    }
    nativeAutoScrollLock = null;
}

function releaseNativeSwipeScrollLock() {
    if (!nativeSwipeScrollLockHeld) return;
    nativeSwipeScrollLockHeld = false;
    endNativeAutoScrollLock();
}

function shouldDeferBranchScrollUnlock(actionType, generating = isGenerationInProgress()) {
    // `context.generate()` may settle before the transport's final streaming
    // updates. Releasing here re-enables SillyTavern's scrollChatToBottom()
    // during those updates, which is why only branch swipes jumped to bottom.
    return actionType === 'generate' && generating;
}

function releaseDeferredBranchScrollLocks() {
    while (deferredBranchScrollLocks > 0) {
        deferredBranchScrollLocks -= 1;
        endNativeAutoScrollLock();
    }
}

function canStartBranchGeneration(liveContext = getLiveContext()) {
    // Generate() emits GENERATION_STARTED before it checks the backend
    // connection. On the no-connection early return, some SillyTavern
    // versions do not emit GENERATION_ENDED, which would strand this module's
    // generation guard and disable every later branch swipe control.
    return liveContext?.onlineStatus !== 'no_connection';
}

function startChatDomWatcher() {
    if (chatDomWatcher || typeof MutationObserver !== 'function') return;
    const schedule = () => {
        window.clearTimeout(chatDomSyncTimer);
        chatDomSyncTimer = window.setTimeout(() => { void reconcile(); }, 180);
        armChatStateWatcher();
    };
    const reconcile = async () => {
        if (!settings?.branchingChatsEnabled) return;
        // The lifecycle flag is only advisory. CHAT_LOADED can be missed by
        // an extension, and waiting on it permanently strands the new chat
        // with an empty viewport. The current identity is the authoritative
        // fallback once chat data has actually changed.
        if (isGenerationInProgress()) {
            schedule();
            return;
        }
        const currentChatKey = getChatKey();
        const currentChatIdentity = getChatIdentity();
        if (!currentChatKey || !currentChatIdentity) {
            graph = null;
            loadedChatKey = null;
            lastChatSignature = '';
            selectedNodeId = null;
            pendingSelectionNodeId = null;
            clearTreeViewport();
            closeWindow();
            document.getElementById(MODULE_BUTTON_ID)?.remove();
            return;
        }
        const keepWindowOpen = panel?.classList.contains('stplus-branching-window-open') === true
            || reopenAfterChatLoad;
        const settledNewChat = currentChatIdentity !== loadedChatKey;
        // Do not let the advisory load flag suppress reconciliation. The
        // current chat state is the source of truth once #chat has settled.
        chatLoadPending = false;
        if (settledNewChat) {
            window.clearTimeout(syncTimer);
            window.clearTimeout(persistTimer);
            persistRevision += 1;
            const hydrationToken = getGraphHydrationToken(currentChatKey, currentChatIdentity);
            if (graphHydration?.token !== hydrationToken) {
                graph = null;
                loadedChatKey = null;
            }
            lastChatSignature = '';
            selectedNodeId = null;
            pendingSelectionNodeId = null;
            loadedChatEventKey = currentChatIdentity;
            loadedChatRawKey = currentChatKey;
            clearTreeViewport();
            if (!await hydrateGraphForCurrentChat(currentChatKey, currentChatIdentity)) return;
        }
        installButton();
        // Chat switching and chat rendering both mutate #chat. Rebuild after
        // the DOM has settled so this path also works when a ST lifecycle
        // event is not delivered to an extension listener.
        syncGraph(settledNewChat);
        if (keepWindowOpen) {
            panel?.classList.add('stplus-branching-window-open');
            scheduleActiveNodeCenter();
        }
        reopenAfterChatLoad = false;
        if (keepWindowOpen && settledNewChat) render();
    };
    chatDomWatcher = new MutationObserver((mutations) => {
        const relevant = mutations.some((mutation) => {
            const target = mutation.target instanceof Element
                ? mutation.target
                : mutation.target?.parentElement;
            // Rendering swipe controls must not schedule another graph sync.
            const controls = '.stplus-branch-swipe-controls';
            if (target?.closest?.(controls)) return false;
            if (target?.closest?.('#chat')) {
                if (mutation.type !== 'childList') return true;
                return [...mutation.addedNodes, ...mutation.removedNodes].some(node => !node.matches?.(controls));
            }
            return Array.from(mutation.addedNodes ?? []).some((node) =>
                node instanceof Element && (node.id === 'chat' || node.closest?.('#chat')));
        });
        if (relevant) schedule();
    });
    chatDomWatcher.observe(document.body, { childList: true, subtree: true, characterData: true });
}
function startChatStateWatcher() {
    if (chatStateWatcher) {
        chatStateWatcher.wake();
        return;
    }
    // Some chat-browser paths replace the chat and/or metadata without
    // reliably emitting every lifecycle event to third-party extensions.
    // Observe the live state itself. The full message signature is included
    // because a few ST paths can reuse the first message object while loading
    // another file; the old identity-only watcher missed that transition.
    const check = async () => {
        if (!settings?.branchingChatsEnabled) return;
        // Never consume the observed state while a response is streaming.
        // Otherwise the final state would look unchanged when generation
        // ends and the graph would miss the completed response.
        if (isGenerationInProgress()) return;
        const currentChatKey = getChatKey();
        const currentChatIdentity = getChatIdentity();
        const currentChatState = JSON.stringify([currentChatKey, currentChatIdentity]);
        if (currentChatState === observedChatState && (!currentChatIdentity || matchesChat(getChat(), lastChatSignature))) return true;
        observedChatState = currentChatState;
        if (!currentChatIdentity) {
            window.clearTimeout(syncTimer);
            window.clearTimeout(persistTimer);
            persistRevision += 1;
            chatLoadPending = false;
            graph = null;
            loadedChatKey = null;
            lastChatSignature = '';
            loadedChatEventKey = null;
            loadedChatRawKey = null;
            selectedNodeId = null;
            pendingSelectionNodeId = null;
            reopenAfterChatLoad = false;
            closeWindow();
            document.getElementById(MODULE_BUTTON_ID)?.remove();
            return;
        }
        // A changed load identity or raw chat key means a different chat was
        // loaded, even if the lifecycle event was absent or arrived early.
        if (currentChatIdentity !== loadedChatKey || currentChatKey !== loadedChatRawKey) {
            const keepWindowOpen = reopenAfterChatLoad
                || panel?.classList.contains('stplus-branching-window-open') === true;
            chatLoadPending = false;
            newChatPending = false;
            const hydrationToken = getGraphHydrationToken(currentChatKey, currentChatIdentity);
            if (graphHydration?.token !== hydrationToken) {
                graph = null;
                loadedChatKey = null;
            }
            lastChatSignature = '';
            selectedNodeId = null;
            pendingSelectionNodeId = null;
            loadedChatEventKey = currentChatIdentity;
            loadedChatRawKey = currentChatKey;
            if (!await hydrateGraphForCurrentChat(currentChatKey, currentChatIdentity)) return;
            syncGraph(true);
            if (keepWindowOpen) {
                panel?.classList.add('stplus-branching-window-open');
                scheduleActiveNodeCenter();
            }
            reopenAfterChatLoad = false;
            render();
            return;
        }
        // The chat can be replaced without a load event while retaining the
        // same identity. Force a viewport rebuild for that settled state.
        if (!matchesChat(getChat(), lastChatSignature)) syncGraph(true);
    };
    // Keep one check in flight. A lifecycle event can shorten a pending
    // idle delay without postponing an already scheduled fast check.
    let delay = CHAT_STATE_POLL_INTERVAL;
    const watcher = {
        timer: null,
        finish() {
            if (watcher.timer === null) return;
            window.clearTimeout(watcher.timer);
            // Cover changes arriving between the last backed-off tick and shutdown.
            void tick();
        },
        wake() {
            if (delay === CHAT_STATE_POLL_INTERVAL) return;
            delay = CHAT_STATE_POLL_INTERVAL;
            if (watcher.timer !== null) {
                window.clearTimeout(watcher.timer);
                watcher.timer = window.setTimeout(tick, delay);
            }
        },
    };
    async function tick() {
        watcher.timer = null;
        try {
            const unchanged = await check();
            delay = unchanged ? Math.min(delay * 2, CHAT_STATE_IDLE_INTERVAL) : CHAT_STATE_POLL_INTERVAL;
        } catch (error) {
            console.error('[SillyTavernPlus] Chat Tree reconciliation failed', error);
            delay = CHAT_STATE_IDLE_INTERVAL;
        }
        if (chatStateWatcher === watcher) watcher.timer = window.setTimeout(tick, delay);
    }
    chatStateWatcher = watcher;
    watcher.timer = window.setTimeout(tick, delay);
}

function getLiveContext() {
    // SillyTavern can replace chat and chat_metadata objects while loading a
    // chat. The context returned during extension startup may still reference
    // the old objects, so use a fresh context for stateful operations.
    try {
        return globalThis.SillyTavern?.getContext?.() ?? context;
    } catch (error) {
        // Some SillyTavern builds briefly throw while the selected character or
        // group is being swapped. Keep the extension alive and use the last
        // context until the next poll/event sees the settled chat.
        return context;
    }
}

const clone = (value) => {
    try {
        return structuredClone(value);
    } catch {
        try {
            return JSON.parse(JSON.stringify(value));
        } catch {
            return value;
        }
    }
};

function newId() {
    if (globalThis.crypto?.randomUUID) return `stplus-${crypto.randomUUID()}`;
    return `stplus-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function stableHash(value) {
    let hash = 2166136261;
    for (const character of String(value ?? '')) {
        hash ^= character.codePointAt(0);
        hash = Math.imul(hash, 16777619);
    }
    return (hash >>> 0).toString(36);
}

function getSidecarName(chatId = getChatKey(), integrity = getChatIntegrity()) {
    return `stplus-tree-${stableHash(`${chatId ?? ''}|${integrity ?? ''}`)}.json`;
}

function ensureSidecarDescriptor(targetGraph) {
    if (!targetGraph || typeof targetGraph !== 'object') return null;
    if (!targetGraph.sidecar || typeof targetGraph.sidecar !== 'object') targetGraph.sidecar = {};
    if (typeof targetGraph.sidecar.name !== 'string' || !targetGraph.sidecar.name) {
        targetGraph.sidecar.name = getSidecarName(targetGraph.chatId, targetGraph.chatIntegrity);
    }
    targetGraph.sidecar.schemaVersion = SIDECAR_SCHEMA_VERSION;
    return targetGraph.sidecar;
}

function getChat() {
    const liveContext = getLiveContext();
    return Array.isArray(liveContext?.chat) ? liveContext.chat : [];
}

function normalizeChatKey(value) {
    if (value === undefined || value === null) return null;
    const normalized = String(value).trim();
    return normalized || null;
}

function getLifecycleChatKey(detail) {
    // CHAT_LOADED is emitted as { detail: { id: characterIndex,
    // character: characters[characterIndex] } }. The character.chat field is
    // the chat filename; detail.id is only a character index and must never
    // be used as a chat ID.
    const loadedDetail = detail?.detail ?? detail;
    return normalizeChatKey(
        loadedDetail?.character?.chat
        ?? loadedDetail?.chatId
        ?? loadedDetail?.chat_id,
    );
}

function getContextChatKey(liveContext = getLiveContext()) {
    // getCurrentChatId() is the documented live accessor. Do not prefer a
    // context property first: some ST versions expose `chatId` as a snapshot
    // while the accessor has already moved to the newly opened chat.
    let currentChatId = null;
    try {
        currentChatId = liveContext?.getCurrentChatId?.();
    } catch (error) {
        currentChatId = null;
    }
    if (currentChatId === undefined || currentChatId === null || String(currentChatId).trim() === '') {
        currentChatId = liveContext?.chatId;
    }
    // Some SillyTavern builds expose the live selected character/group on the
    // context but return an empty value from getCurrentChatId() briefly while
    // a profile-backed chat is being applied. Resolve the same filename from
    // those documented context collections before using integrity.
    if (currentChatId === undefined || currentChatId === null || String(currentChatId).trim() === '') {
        const characterId = liveContext?.characterId;
        const character = characterId !== undefined && characterId !== null
            ? liveContext?.characters?.[characterId]
            : null;
        const groupId = liveContext?.groupId;
        const group = groupId !== undefined && groupId !== null
            ? liveContext?.groups?.find?.((item) => String(item?.id) === String(groupId))
            : null;
        currentChatId = group?.chat_id ?? character?.chat;
    }
    // Older SillyTavern context versions do not expose chatId at all. Since
    // Loaded chats have a stable metadata integrity token. Use it as a
    // chat-scoped fallback even before the filename accessor catches up. This
    // keeps later chat opens addressable without ever using the character ID
    // (which would incorrectly merge multiple chats for one character).
    if (currentChatId === undefined || currentChatId === null || String(currentChatId).trim() === '') {
        const integrity = liveContext?.chatMetadata?.integrity ?? liveContext?.chat_metadata?.integrity;
        // Integrity is created by SillyTavern before CHAT_LOADED and is
        // scoped to the chat file. Do not require chat.length here: a new
        // chat can be between metadata assignment and its first render.
        if (typeof integrity === 'string' && integrity.trim()) {
            currentChatId = `integrity:${integrity}`;
        }
    }
    return normalizeChatKey(currentChatId);
}

function getVisibleChatKey() {
    // The selected-chat field is maintained by SillyTavern's chat browser and
    // remains available on builds where the public context accessor is late
    // to update. Only use it when it contains a real filename; an empty field
    // is also used for the neutral/unsaved-chat state.
    const selectedChat = document.querySelector('#selected_chat_pole');
    return normalizeChatKey(selectedChat?.value ?? selectedChat?.getAttribute('value'));
}

function noteLifecycleChatKey(chatKey) {
    const normalized = normalizeChatKey(chatKey);
    if (!normalized) {
        lifecycleChatKey = null;
        pendingLifecycleChatKey = null;
        pendingLifecycleChatKeyUntil = 0;
        return;
    }
    lifecycleChatKey = normalized;
    // Keep an event-provided filename authoritative briefly while
    // getContext() catches up. After that window, the live accessor wins so
    // eventless chat-browser implementations can still be detected.
    pendingLifecycleChatKey = normalized;
    pendingLifecycleChatKeyUntil = Date.now() + 1500;
}

function getChatKey() {
    const liveContext = getLiveContext();
    const contextChatKey = getContextChatKey(liveContext) ?? getVisibleChatKey();
    if (pendingLifecycleChatKey) {
        if (contextChatKey === pendingLifecycleChatKey) {
            pendingLifecycleChatKey = null;
            pendingLifecycleChatKeyUntil = 0;
            lifecycleChatKey = contextChatKey;
        } else if (Date.now() < pendingLifecycleChatKeyUntil) {
            return pendingLifecycleChatKey;
        } else {
            pendingLifecycleChatKey = null;
            pendingLifecycleChatKeyUntil = 0;
        }
    }
    if (contextChatKey) {
        lifecycleChatKey = contextChatKey;
        return contextChatKey;
    }
    // Keep the event-provided filename as a stable fallback while an active
    // chat is still present. This covers builds where the context accessor
    // remains empty after chat load, while the active-chat checks prevent a
    // closed chat from resurrecting the previous tree.
    const hasActiveChatData = getChat().length > 0 || Boolean(getChatIntegrity());
    if (lifecycleChatKey && hasActiveChatData) return lifecycleChatKey;
    return null;
}

function getChatIdentity() {
    const chatKey = getChatKey();
    if (!chatKey) return null;
    // Chat IDs can be reused or remain unchanged while SillyTavern loads a
    // different file. Include the integrity value and the object identity
    // of the first loaded message as an in-memory load token. That token stays
    // stable while replies are appended, but changes when another chat file
    // is loaded—even when its greeting text is equal. Do not use metadata
    // object identity: updateChatMetadata replaces that object on every save.
    const firstMessage = getChat()[0] ?? null;
    return chatKey + '::' + (getChatIntegrity() ?? 'unknown')
        + '::first-' + getObjectIdentityToken(firstMessage);
}

const EMPTY_CHAT_METADATA = {};

function getChatMetadata() {
    const liveContext = getLiveContext();
    return liveContext?.chatMetadata ?? liveContext?.chat_metadata ?? EMPTY_CHAT_METADATA;
}

function getChatIntegrity() {
    const integrity = getChatMetadata()?.integrity;
    return typeof integrity === 'string' && integrity.trim() ? integrity : null;
}

function getGraphBackupStorageKey(chatId = getChatKey(), integrity = getChatIntegrity()) {
    if (!chatId) return null;
    return `${GRAPH_BACKUP_STORAGE_PREFIX}${encodeURIComponent(chatId)}:${encodeURIComponent(integrity ?? 'unknown')}`;
}

function readBackupGraph(currentChatId) {
    const storageKey = getGraphBackupStorageKey(currentChatId);
    if (!storageKey) return null;
    try {
        const raw = window.localStorage?.getItem(storageKey);
        if (!raw) return null;
        const stored = JSON.parse(raw);
        if (!stored || typeof stored !== 'object') return null;
        const currentIntegrity = getChatIntegrity();
        if (stored.chatId && currentChatId && String(stored.chatId) !== String(currentChatId)) return null;
        if (stored.chatIntegrity && currentIntegrity && stored.chatIntegrity !== currentIntegrity) return null;
        const backup = {
            schemaVersion: SCHEMA_VERSION,
            chatId: typeof stored.chatId === 'string' ? stored.chatId : currentChatId,
            chatIntegrity: typeof stored.chatIntegrity === 'string' ? stored.chatIntegrity : currentIntegrity,
            sidecar: stored.sidecar && typeof stored.sidecar === 'object' ? clone(stored.sidecar) : null,
            turnRecords: stored.turnRecords && typeof stored.turnRecords === 'object'
                ? clone(stored.turnRecords)
                : {},
            messageRecords: stored.messageRecords && typeof stored.messageRecords === 'object'
                ? stored.messageRecords
                : {},
            nodes: stored.nodes && typeof stored.nodes === 'object'
                ? Object.fromEntries(Object.entries(stored.nodes).filter(([, node]) => node && typeof node === 'object'))
                : {},
            activePath: Array.isArray(stored.activePath) ? stored.activePath.filter((id) => typeof id === 'string') : [],
        };
        hydrateGraph(backup);
        normalizeGraph(backup);
        pruneEmptyNodes(backup);
        normalizeGraph(backup);
        return backup;
    } catch {
        return null;
    }
}

function mergeStoredGraphs(primary, backup) {
    if (!primary || !backup) return primary;
    const merged = clone(primary) ?? primary;
    ensureTurnRecords(merged);
    ensureTurnRecords(backup);
    Object.entries(backup.turnRecords ?? {}).forEach(([turnId, backupRecord]) => {
        const primaryRecord = normalizeTurnRecord(merged.turnRecords?.[turnId]);
        const fallbackRecord = normalizeTurnRecord(backupRecord);
        const count = Math.max(primaryRecord.variants.length, fallbackRecord.variants.length);
        merged.turnRecords[turnId] = {
            base: Object.keys(primaryRecord.base).length ? primaryRecord.base : fallbackRecord.base,
            variants: Array.from({ length: count }, (_, index) => primaryRecord.variants[index] ?? fallbackRecord.variants[index]),
        };
    });
    if (!merged.sidecar && backup.sidecar) merged.sidecar = clone(backup.sidecar);
    const existingKeys = new Set(Object.values(merged.nodes ?? {}).map((node) => node?.key).filter(Boolean));
    for (const [id, node] of Object.entries(backup.nodes ?? {})) {
        if (merged.nodes[id] || existingKeys.has(node?.key)) continue;
        merged.nodes[id] = clone(node) ?? node;
        if (node?.key) existingKeys.add(node.key);
    }
    if ((!Array.isArray(merged.activePath) || merged.activePath.length === 0) && Array.isArray(backup.activePath)) {
        merged.activePath = [...backup.activePath];
    }
    hydrateGraph(merged);
    normalizeGraph(merged);
    return merged;
}

function createGraph(chatId = null) {
    const targetGraph = {
        schemaVersion: SCHEMA_VERSION,
        chatId,
        chatIntegrity: getChatIntegrity(),
        sidecar: null,
        // A turn owns the immutable base message plus every native/tree
        // variant. Nodes only identify a particular variant; they no longer
        // own competing copies of a message's swipe array.
        turnRecords: {},
        // Read-only migration source for schema <= 4. Never written again.
        messageRecords: {},
        nodes: {},
        activePath: [],
    };
    ensureSidecarDescriptor(targetGraph);
    return targetGraph;
}

function readStoredGraph(currentChatId = getChatKey()) {
    let stored = getChatMetadata()?.[METADATA_KEY];
    if (typeof stored === 'string') {
        try {
            stored = JSON.parse(stored);
        } catch {
            stored = null;
        }
    }
    if (!stored || typeof stored !== 'object') {
        return mergeStoredGraphs(createGraph(currentChatId), readBackupGraph(currentChatId));
    }
    const currentIntegrity = getChatIntegrity();
    if (typeof stored.chatId === 'string' && currentChatId && stored.chatId !== currentChatId) {
        const sameRenamedChat = stored.chatIntegrity && currentIntegrity && stored.chatIntegrity === currentIntegrity;
        if (!sameRenamedChat) {
            return mergeStoredGraphs(createGraph(currentChatId), readBackupGraph(currentChatId));
        }
    }
    const storedNodes = stored.nodes && typeof stored.nodes === 'object' ? stored.nodes : {};
    const targetGraph = {
        schemaVersion: SCHEMA_VERSION,
        chatId: typeof stored.chatId === 'string' ? stored.chatId : null,
        chatIntegrity: typeof stored.chatIntegrity === 'string' ? stored.chatIntegrity : null,
        sidecar: stored.sidecar && typeof stored.sidecar === 'object' ? clone(stored.sidecar) : null,
        turnRecords: stored.turnRecords && typeof stored.turnRecords === 'object'
            ? clone(stored.turnRecords)
            : {},
        messageRecords: stored.messageRecords && typeof stored.messageRecords === 'object'
            ? clone(stored.messageRecords)
            : {},
        nodes: Object.fromEntries(Object.entries(storedNodes).filter(([, node]) => node && typeof node === 'object')),
        activePath: Array.isArray(stored.activePath) ? stored.activePath.filter((id) => typeof id === 'string') : [],
    };
    hydrateGraph(targetGraph);
    normalizeGraph(targetGraph);
    pruneEmptyNodes(targetGraph);
    normalizeGraph(targetGraph);
    // Metadata is authoritative, but retain a chat-scoped local mirror as a
    // recovery source if a competing save temporarily wrote an older header.
    return mergeStoredGraphs(targetGraph, readBackupGraph(currentChatId));
}

function getNodeMessageRef(node) {
    if (typeof node?.messageRef === 'string' && node.messageRef) return node.messageRef;
    return `${node?.parentId ?? 'root'}|${Number(node?.sourceIndex) || 0}|${node?.role ?? 'assistant'}`;
}

function getNodeTurnId(node) {
    if (typeof node?.turnId === 'string' && node.turnId) return node.turnId;
    return `turn:${getNodeMessageRef(node)}`;
}

function getNodeVariantId(node) {
    if (typeof node?.variantId === 'string' && node.variantId) return node.variantId;
    return String(node?.id ?? `legacy-${Number(node?.swipeIndex) || 0}`);
}

function cloneMessageBody(message) {
    const { swipes, swipe_info, ...body } = message ?? {};
    return clone(body) ?? {};
}

function createTurnBase(node) {
    const source = cloneMessageBody(node?.message);
    delete source.swipe_id;
    source.mes = String(node?.content ?? source.mes ?? '');
    return source;
}

function normalizeTurnRecord(record) {
    if (!record || typeof record !== 'object') return { base: {}, variants: [] };
    const base = record.base && typeof record.base === 'object' ? clone(record.base) : {};
    const variants = Array.isArray(record.variants) ? record.variants : [];
    return {
        base,
        variants: variants.map((variant, index) => ({
            id: typeof variant?.id === 'string' && variant.id ? variant.id : `legacy-${index}`,
            text: String(variant?.text ?? ''),
            swipeInfo: variant?.swipeInfo === undefined ? undefined : clone(variant.swipeInfo),
        })),
    };
}

function ensureTurnRecords(targetGraph) {
    if (!targetGraph || typeof targetGraph !== 'object') return {};
    if (!targetGraph.turnRecords || typeof targetGraph.turnRecords !== 'object') targetGraph.turnRecords = {};
    const legacy = targetGraph.messageRecords && typeof targetGraph.messageRecords === 'object'
        ? targetGraph.messageRecords
        : {};
    Object.values(targetGraph.nodes ?? {}).forEach((node) => {
        node.messageRef = getNodeMessageRef(node);
        node.turnId = getNodeTurnId(node);
        node.variantId = getNodeVariantId(node);
        if (!targetGraph.turnRecords[node.turnId] && legacy[node.messageRef]) {
            const old = legacy[node.messageRef];
            targetGraph.turnRecords[node.turnId] = {
                base: clone(old.base) ?? {},
                variants: (old.swipes ?? []).map((text, index) => ({
                    id: `legacy-${index}`,
                    text: String(text ?? ''),
                    swipeInfo: old.swipeInfo?.[index] === undefined ? undefined : clone(old.swipeInfo[index]),
                })),
            };
        }
        // Schema 4 had no per-variant ID in the sidecar. Bind each migrated
        // array slot to the stable node ID before hydration; otherwise every
        // dormant branch node would temporarily resolve to variant zero.
        const migrated = targetGraph.turnRecords[node.turnId];
        const legacyIndex = Number(node.swipeIndex);
        if (legacy[node.messageRef]
            && Number.isInteger(legacyIndex)
            && migrated?.variants?.[legacyIndex]?.id?.startsWith('legacy-')) {
            migrated.variants[legacyIndex].id = node.variantId;
        }
    });
    Object.entries(targetGraph.turnRecords).forEach(([turnId, record]) => {
        targetGraph.turnRecords[turnId] = normalizeTurnRecord(record);
    });
    return targetGraph.turnRecords;
}

// Rebuild records only from the graph's latest node snapshots, while retaining
// unrendered legacy variants. This is the single reconciliation boundary: no
// navigation path is allowed to choose between stale node swipe arrays.
function rebuildTurnRecords(targetGraph) {
    const records = ensureTurnRecords(targetGraph);
    const grouped = new Map();
    Object.values(targetGraph?.nodes ?? {}).forEach((node) => {
        const turnId = getNodeTurnId(node);
        node.turnId = turnId;
        node.variantId = getNodeVariantId(node);
        if (!grouped.has(turnId)) grouped.set(turnId, []);
        grouped.get(turnId).push(node);
    });
    grouped.forEach((nodes, turnId) => {
        const prior = normalizeTurnRecord(records[turnId]);
        const snapshot = nodes.map((node) => node.message)
            .filter((message) => Array.isArray(message?.swipes))
            .sort((left, right) => right.swipes.length - left.swipes.length)[0];
        const count = Math.max(
            prior.variants.length,
            snapshot?.swipes?.length ?? 0,
            ...nodes.map((node) => Number(node.swipeIndex) + 1),
        );
        const bySlot = new Map();
        for (const node of nodes) {
            const slot = Number(node.swipeIndex);
            if (!bySlot.has(slot)) bySlot.set(slot, node);
        }
        const variants = Array.from({ length: Math.max(0, count) }, (_, index) => {
            const matchingNode = bySlot.get(index);
            const previous = prior.variants[index];
            const text = matchingNode?.content
                ?? snapshot?.swipes?.[index]
                ?? previous?.text
                ?? '';
            return {
                id: matchingNode?.variantId ?? previous?.id ?? `legacy-${index}`,
                text: String(text),
                swipeInfo: matchingNode?.message?.swipe_info?.[index]
                    ?? snapshot?.swipe_info?.[index]
                    ?? previous?.swipeInfo,
            };
        });
        records[turnId] = {
            base: createTurnBase(nodes.find((node) => node.message) ?? nodes[0]),
            variants,
        };
    });
    return records;
}

// A sidecar can legitimately contain more variants than the graph has nodes:
// older builds stored the full native swipe array even when a late DOM/event
// reconciliation missed one of its siblings. The record is canonical, so
// restore those meaningful variants as navigable tree nodes rather than
// silently making them unreachable.
function turnArrays(record) {
    const swipes = record.variants.map(variant => String(variant?.text ?? ''));
    const info = record.variants.map(variant => variant?.swipeInfo);
    return info.some(value => value !== undefined) ? { swipes, swipe_info: clone(info) } : { swipes };
}

function ensureTurnRecordNodes(targetGraph, records = ensureTurnRecords(targetGraph), views = new Map()) {
    const groups = new Map();
    for (const node of Object.values(targetGraph.nodes ?? {})) {
        const key = getNodeTurnId(node);
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(node);
    }
    Object.entries(records).forEach(([turnId, record]) => {
        const siblings = groups.get(turnId);
        if (!siblings) return;
        const template = siblings[0];
        if (!template || !Array.isArray(record?.variants)) return;
        const ids = new Set(siblings.map(node => node.variantId));
        const slots = new Set(siblings.map(node => Number(node.swipeIndex)));
        let arrays = views.get(turnId)?.arrays;
        record.variants.forEach((variant, swipeIndex) => {
            if (ids.has(variant.id) || slots.has(swipeIndex)) return;
            const content = String(variant?.text ?? '');
            arrays ??= turnArrays(record);
            const syntheticMessage = {
                ...(clone(record.base) ?? {}),
                ...arrays,
                swipe_id: swipeIndex,
                mes: content,
            };
            if (!isRepresentableVariant(syntheticMessage, swipeIndex, content)) return;
            const id = typeof variant?.id === 'string'
                && variant.id
                && !targetGraph.nodes[variant.id]
                ? variant.id
                : newId();
            variant.id = id;
            const { message, ...metadata } = template;
            const node = {
                ...clone(metadata),
                id,
                key: getNodeKey(template.parentId, template.sourceIndex, swipeIndex, content),
                swipeIndex,
                variantCount: record.variants.length,
                content,
                message: syntheticMessage,
                turnId,
                variantId: id,
                createdAt: Number(template.createdAt) || Date.now(),
            };
            targetGraph.nodes[id] = node;
            ids.add(id);
            slots.add(swipeIndex);
        });
    });
    return targetGraph;
}

function compactGraph(targetGraph, { includeRecords = true } = {}) {
    rebuildTurnRecords(targetGraph);
    const compact = {
        schemaVersion: SCHEMA_VERSION,
        chatId: targetGraph?.chatId ?? null,
        chatIntegrity: targetGraph?.chatIntegrity ?? null,
        sidecar: clone(targetGraph?.sidecar) ?? null,
        turnRecords: includeRecords ? clone(targetGraph?.turnRecords ?? {}) : undefined,
        nodes: {},
        activePath: Array.isArray(targetGraph?.activePath) ? [...targetGraph.activePath] : [],
    };
    ensureSidecarDescriptor(compact);
    Object.values(targetGraph?.nodes ?? {}).forEach((sourceNode) => {
        const messageRef = getNodeMessageRef(sourceNode);
        const { message, ...metadata } = sourceNode;
        const node = clone(metadata);
        node.messageRef = messageRef;
        compact.nodes[node.id] = node;
    });
    if (!includeRecords) delete compact.turnRecords;
    return compact;
}

function hydrateGraph(targetGraph) {
    if (!targetGraph || typeof targetGraph !== 'object') return targetGraph;
    const records = ensureTurnRecords(targetGraph);
    const views = new Map();
    Object.values(targetGraph.nodes ?? {}).forEach((node) => {
        const messageRef = getNodeMessageRef(node);
        node.messageRef = messageRef;
        node.turnId = getNodeTurnId(node);
        node.variantId = getNodeVariantId(node);
        const record = records[node.turnId];
        if (!record || typeof record !== 'object') {
            node.message = node.message && typeof node.message === 'object'
                ? node.message
                : {
                    mes: String(node.content ?? ''),
                    name: node.name,
                    is_user: node.role === 'user',
                    role: node.role,
                };
            return;
        }
        const message = clone(record.base) ?? {};
        if (Array.isArray(record.variants) && record.variants.length > 0) {
            let view = views.get(node.turnId);
            if (!view) {
                const positions = new Map();
                record.variants.forEach((variant, index) => {
                    if (!positions.has(variant.id)) positions.set(variant.id, index);
                });
                view = { arrays: turnArrays(record), positions };
                views.set(node.turnId, view);
            }
            Object.assign(message, view.arrays);
            const variantIndex = view.positions.get(node.variantId) ?? 0;
            message.swipe_id = variantIndex;
            node.swipeIndex = variantIndex;
            node.content = message.swipes[variantIndex] ?? String(node.content ?? '');
        }
        message.mes = String(node.content ?? message.mes ?? '');
        restoreActiveSwipeDisplayMetadata(message);
        node.message = message;
    });
    ensureTurnRecordNodes(targetGraph, records, views);
    return targetGraph;
}

function writeStoredGraph() {
    if (!graph || !getChatKey()) return;
    graph.chatId = getChatKey();
    graph.chatIntegrity = getChatIntegrity();
    ensureSidecarDescriptor(graph);
    const recoveryPayload = compactGraph(graph, { includeRecords: true });
    const { turnRecords, ...payload } = recoveryPayload;
    const sequence = ++graphWriteSequence;
    let serialized;
    // Keep a browser-local recovery mirror keyed by chat ID + integrity before
    // the asynchronous server save begins. This never crosses chats.
    try {
        const storageKey = getGraphBackupStorageKey();
        serialized = JSON.stringify(recoveryPayload);
        if (storageKey) window.localStorage?.setItem(storageKey, serialized);
    } catch {
        // Private browsing/storage quotas must not prevent normal chat saves.
    }
    publishGraphIndex(payload);
    return { sequence, serialized, payload };
}

function publishGraphIndex(payload) {
    const liveContext = getLiveContext();
    if (typeof liveContext?.updateChatMetadata === 'function') {
        liveContext.updateChatMetadata({ [METADATA_KEY]: payload }, false);
    } else if (liveContext?.chatMetadata && typeof liveContext.chatMetadata === 'object') {
        liveContext.chatMetadata[METADATA_KEY] = payload;
    }
}

function encodeBase64Utf8(value) {
    const bytes = new TextEncoder().encode(String(value));
    let binary = '';
    for (let index = 0; index < bytes.length; index += 0x8000) {
        binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
    }
    return btoa(binary);
}

async function getNativeRequestHeaders() {
    try {
        // Third-party modules are loaded as ESM without a direct static import
        // of SillyTavern's script module. Resolve it lazily so the extension's
        // standalone test harness and older ST builds remain compatible.
        const nativeScript = await import('/script.js');
        return nativeScript.getRequestHeaders?.() ?? {};
    } catch {
        return {};
    }
}

async function saveGraphSidecar(targetGraph, serialized) {
    if (!targetGraph || !getChatKey()) return false;
    const descriptor = ensureSidecarDescriptor(targetGraph);
    if (!serialized) throw new Error('Missing serialized chat tree');
    const response = await fetch('/api/files/upload', {
        method: 'POST',
        headers: { ...await getNativeRequestHeaders(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: descriptor.name, data: encodeBase64Utf8(serialized) }),
    });
    if (!response.ok) throw new Error(`Sidecar upload failed (${response.status})`);
    let result = null;
    try { result = await response.json(); } catch { /* older servers return an empty body */ }
    if (result?.path) descriptor.path = result.path;
    descriptor.updatedAt = Date.now();
    return true;
}

async function loadGraphSidecar(targetGraph) {
    if (!targetGraph || Object.keys(targetGraph.turnRecords ?? {}).length > 0
        || Object.keys(targetGraph.messageRecords ?? {}).length > 0) return targetGraph;
    const descriptor = targetGraph.sidecar;
    const path = descriptor?.path
        || (descriptor?.name ? `/user/files/${encodeURIComponent(descriptor.name)}` : null);
    if (!path) return targetGraph;
    try {
        const response = await fetch(path, { cache: 'no-store', headers: await getNativeRequestHeaders() });
        if (!response.ok) return targetGraph;
        const payload = await response.json();
        if (!payload || typeof payload !== 'object') return targetGraph;
        if (payload.chatId && targetGraph.chatId && payload.chatId !== targetGraph.chatId) return targetGraph;
        if (payload.chatIntegrity && targetGraph.chatIntegrity && payload.chatIntegrity !== targetGraph.chatIntegrity) return targetGraph;
        if ((payload.turnRecords && typeof payload.turnRecords === 'object')
            || (payload.messageRecords && typeof payload.messageRecords === 'object')) {
            targetGraph.turnRecords = payload.turnRecords && typeof payload.turnRecords === 'object'
                ? clone(payload.turnRecords)
                : {};
            targetGraph.messageRecords = payload.messageRecords && typeof payload.messageRecords === 'object'
                ? clone(payload.messageRecords)
                : {};
            hydrateGraph(targetGraph);
            normalizeGraph(targetGraph);
        }
    } catch (error) {
        console.warn('[SillyTavernPlus] Chat tree sidecar load failed; using available recovery data.', error);
    }
    return targetGraph;
}

function getGraphHydrationToken(chatKey, chatIdentity) {
    return `${String(chatKey ?? '')}\u0000${String(chatIdentity ?? '')}`;
}

async function hydrateGraphForCurrentChat(chatKey = getChatKey(), chatIdentity = getChatIdentity()) {
    if (!chatKey || !chatIdentity) return false;
    const token = getGraphHydrationToken(chatKey, chatIdentity);
    if (graphHydration?.token === token) return graphHydration.promise;

    const candidate = readStoredGraph(chatKey);
    graph = candidate;
    const promise = (async () => {
        await loadGraphSidecar(candidate);
        if (graph !== candidate || getChatKey() !== chatKey || getChatIdentity() !== chatIdentity) return false;
        loadedChatKey = chatIdentity;
        return true;
    })().finally(() => {
        if (graphHydration?.token === token) graphHydration = null;
    });
    graphHydration = { token, promise };
    return promise;
}

async function saveCurrentChat(liveContext = getLiveContext()) {
    const identity = getChatIdentity();
    const enqueue = (operation) => {
        const previous = globalThis.stplusChatSaveQueue instanceof Promise
            ? globalThis.stplusChatSaveQueue
            : Promise.resolve();
        const next = previous.catch(() => {}).then(operation);
        globalThis.stplusChatSaveQueue = next.catch(() => {});
        return next;
    };
    return enqueue(async () => {
        if (identity !== getChatIdentity()) return;
        // Current SillyTavern exposes saveChat; older builds may only expose
        // saveMetadata. Both persist the complete chat, so choose one API only.
        if (typeof liveContext?.saveChat === 'function') return liveContext.saveChat();
        if (typeof liveContext?.saveMetadata === 'function') return liveContext.saveMetadata();
        return undefined;
    });
}

function schedulePersist() {
    let snapshot = writeStoredGraph();
    if (!snapshot) return;
    const target = graph;
    const backupKey = getGraphBackupStorageKey();
    const revision = ++persistRevision;
    const current = () => revision === persistRevision && target === graph
        && backupKey && backupKey === getGraphBackupStorageKey();
    window.clearTimeout(persistTimer);
    persistTimer = window.setTimeout(() => {
        // Serialize saves so an older request cannot finish after a newer
        // request and restore an incomplete graph. Also refuse to save if
        // the active chat changed while this revision was queued.
        persistQueue = persistQueue.catch(() => {}).then(async () => {
            if (!current()) return;
            // Navigation can synchronously save a new active path without
            // scheduling another upload. Never send a stale queued path.
            if (snapshot.sequence !== graphWriteSequence) snapshot = writeStoredGraph();
            // The native chat metadata now contains only the compact graph
            // index. Keep the complete normalized records in a separate,
            // user-scoped sidecar before saving the chat pointer. If the
            // upload is unavailable, the compact metadata/local mirror still
            // preserves the tree and avoids reintroducing the old payload.
            try {
                await saveGraphSidecar(target, snapshot.serialized);
            } catch (error) {
                console.warn('[SillyTavernPlus] Chat tree sidecar save failed; using compact chat metadata fallback.', error);
            }
            if (!current()) return;
            if (snapshot.sequence !== graphWriteSequence) {
                writeStoredGraph();
            } else {
                // The uploaded bytes already match the recovery copy. Only
                // the server-assigned descriptor needs to reach chat metadata.
                publishGraphIndex({ ...snapshot.payload, sidecar: clone(target.sidecar) });
            }
            const liveContext = getLiveContext();
            // SillyTavern's metadata save is a full chat save. One serialized
            // save prevents an older snapshot from overwriting this graph.
            await saveCurrentChat(liveContext);
        });
    }, PERSIST_DELAY);
}

function getActiveSwipeIndex(message) {
    if (!Array.isArray(message?.swipes) || message.swipes.length === 0) return 0;
    const value = Number.parseInt(message.swipe_id, 10);
    if (Number.isInteger(value) && value >= 0 && value < message.swipes.length) return value;
    const current = String(message?.mes ?? '');
    const matching = message.swipes.findIndex((swipe) => String(swipe) === current);
    return matching >= 0 ? matching : 0;
}

// SillyTavern keeps per-swipe render overrides (including display_text) in
// swipe_info, while the renderer reads the active override from message.extra.
// Reconstructed branch messages must promote the selected slot's metadata
// before rendering, otherwise a jump can show an old or blank override.
function restoreActiveSwipeDisplayMetadata(message) {
    if (!message || typeof message !== 'object') return message;
    const swipeIndex = getActiveSwipeIndex(message);
    const swipeExtra = message?.swipe_info?.[swipeIndex]?.extra;
    if (!swipeExtra || typeof swipeExtra !== 'object') return message;
    message.extra = {
        ...(message.extra && typeof message.extra === 'object' ? message.extra : {}),
        ...clone(swipeExtra),
    };
    return message;
}

// Native stopped/failed generations can advance swipe_id before a matching
// entry reaches swipes. Once the turn is settled, the array is authoritative:
// an impossible index (for example 4/3) must not become a phantom branch.
function normalizeLiveSwipeState(message) {
    if (!Array.isArray(message?.swipes) || message.swipes.length === 0) return false;
    const rawIndex = Number.parseInt(message.swipe_id, 10);
    if (Number.isInteger(rawIndex) && rawIndex >= 0 && rawIndex < message.swipes.length) return false;
    const current = String(message?.mes ?? '');
    const matching = message.swipes.lastIndexOf(current);
    const normalized = matching >= 0
        ? matching
        : Math.max(0, Math.min(Number.isInteger(rawIndex) ? rawIndex : 0, message.swipes.length - 1));
    if (message.swipe_id === normalized) return false;
    message.swipe_id = normalized;
    return true;
}

// SillyTavern's native editor updates mes immediately, while some edit paths
// leave the current entry in swipes stale until a later save/render. The
// visible, confirmed message is authoritative once generation is settled.
// Reconcile it before any graph snapshot or branch replacement is built.
function reconcileLiveActiveSwipeContent(message) {
    if (!Array.isArray(message?.swipes) || message.swipes.length === 0) return false;
    const swipeIndex = getActiveSwipeIndex(message);
    const liveContent = String(message?.mes ?? '');
    if (String(message.swipes[swipeIndex] ?? '') === liveContent) return false;
    message.swipes[swipeIndex] = liveContent;
    return true;
}

function getVariantContents(message) {
    if (Array.isArray(message?.swipes) && message.swipes.length > 0) {
        return message.swipes.map((swipe) => String(swipe ?? ''));
    }
    return [String(message?.mes ?? '')];
}

function getNodeRole(message) {
    if (message?.is_system === true || message?.role === 'system') return 'system';
    if (message?.is_user === true || message?.role === 'user') return 'user';
    return 'assistant';
}

function getNodeLabel(message, sourceIndex, swipeIndex, variantCount) {
    const role = getNodeRole(message);
    const name = String(message?.name ?? '').trim();
    const speaker = name || role;
    return variantCount > 1 ? `${speaker} ${sourceIndex + 1}.${swipeIndex + 1}` : `${speaker} ${sourceIndex + 1}`;
}

function getNodeDepth(node) {
    return Number.isInteger(node?.depth) ? node.depth : Math.max(0, Number(node?.sourceIndex) || 0);
}

function getNodeKey(parentId, sourceIndex, swipeIndex, content) {
    return `${parentId ?? 'root'}|${sourceIndex}|${swipeIndex}|${content}`;
}

function hasMeaningfulContent(content) {
    return String(content ?? '').trim().length > 0;
}

function hasMeaningfulSwipeInfo(message, swipeIndex) {
    const info = message?.swipe_info?.[swipeIndex];
    if (!info || typeof info !== 'object') return false;
    // A stopped/partial native swipe can have no visible text while still
    // carrying the generation/reasoning record that makes it a real swipe.
    // Do not use send_date alone: transient placeholders commonly have that.
    return hasMeaningfulContent(info.gen_started)
        || hasMeaningfulContent(info.gen_finished)
        || hasMeaningfulContent(info.extra?.reasoning)
        || hasMeaningfulContent(info.extra?.reasoning_display_text);
}

function isRepresentableVariant(message, swipeIndex, content) {
    return hasMeaningfulContent(content) || hasMeaningfulSwipeInfo(message, swipeIndex);
}

function hasMeaningfulNode(node) {
    return hasMeaningfulContent(node?.content)
        || hasMeaningfulContent(node?.message?.mes)
        || hasMeaningfulContent(node?.message?.reasoning)
        || hasMeaningfulContent(node?.message?.extra?.reasoning)
        || hasMeaningfulContent(node?.message?.extra?.reasoning_display_text)
        || hasMeaningfulContent(node?.message?.extra?.display_text)
        || hasMeaningfulSwipeInfo(node?.message, node?.swipeIndex);
}

// Earlier versions observed MESSAGE_RECEIVED and DOM mutations while a
// response was streaming. That produced a new node for every partial/empty
// assistant placeholder. Remove those legacy nodes and reconnect any child
// nodes to their real parent before rebuilding the active path.
function pruneEmptyNodes(targetGraph) {
    const emptyIds = new Set(Object.values(targetGraph?.nodes ?? {})
        .filter((node) => !hasMeaningfulNode(node))
        .map((node) => node.id));
    if (emptyIds.size === 0) return false;

    for (const node of Object.values(targetGraph.nodes)) {
        if (!emptyIds.has(node.parentId)) continue;
        const emptyParent = targetGraph.nodes[node.parentId];
        node.parentId = emptyParent?.parentId ?? null;
        node.key = getNodeKey(node.parentId, node.sourceIndex, node.swipeIndex, node.content);
    }
    emptyIds.forEach((id) => delete targetGraph.nodes[id]);
    targetGraph.activePath = (targetGraph.activePath ?? []).filter((id) => !emptyIds.has(id));
    normalizeGraph(targetGraph);
    return true;
}

// Stored graphs from the first versions used the linear chat index for layout.
// A branch is a tree edge, however, so depth must be derived from parent links.
// Normalize old metadata on load and also repair orphaned/cyclic links before
// the renderer uses it.
function normalizeGraph(targetGraph) {
    const nodes = targetGraph?.nodes ?? {};
    const validIds = new Set(Object.keys(nodes));
    for (const [id, node] of Object.entries(nodes)) {
        node.id = id;
        node.parentId = validIds.has(node.parentId) && node.parentId !== id ? node.parentId : null;
        node.sourceIndex = Number.isInteger(node.sourceIndex) ? node.sourceIndex : 0;
        node.swipeIndex = Number.isInteger(node.swipeIndex) ? node.swipeIndex : 0;
        node.variantCount = Math.max(1, Number(node.variantCount) || 1);
        node.createdAt = Number(node.createdAt) || 0;
    }

    const visiting = new Set();
    const resolved = new Map();
    const resolveDepth = (node) => {
        if (!node || resolved.has(node.id)) return resolved.get(node?.id) ?? 0;
        if (visiting.has(node.id)) {
            node.parentId = null;
            resolved.set(node.id, 0);
            return 0;
        }
        visiting.add(node.id);
        const parent = node.parentId ? nodes[node.parentId] : null;
        const depth = parent ? resolveDepth(parent) + 1 : 0;
        visiting.delete(node.id);
        resolved.set(node.id, depth);
        node.depth = depth;
        return depth;
    };
    Object.values(nodes).forEach(resolveDepth);
    targetGraph.activePath = (targetGraph.activePath ?? []).filter((id) => validIds.has(id));
    targetGraph.schemaVersion = SCHEMA_VERSION;
}

function getMessageNodeId(message, swipeIndex) {
    const swipeInfoId = message?.swipe_info?.[swipeIndex]?.extra?.[NODE_ID_FIELD];
    if (typeof swipeInfoId === 'string' && swipeInfoId.trim()) return swipeInfoId;
    const directId = message?.extra?.[NODE_ID_FIELD];
    return typeof directId === 'string' && directId.trim() ? directId : null;
}

function getChatNodeIds(targetGraph, chat) {
    const liveIds = new Set();
    if (!targetGraph?.nodes || !Array.isArray(chat)) return liveIds;
    chat.forEach((message) => {
        const variants = getVariantContents(message);
        variants.forEach((content, swipeIndex) => {
            if (!isRepresentableVariant(message, swipeIndex, content)) return;
            const nodeId = getMessageNodeId(message, swipeIndex);
            if (nodeId && targetGraph.nodes[nodeId]) liveIds.add(nodeId);
        });
    });
    return liveIds;
}

function collectGraphDescendants(targetGraph, rootId) {
    const descendants = new Set([rootId]);
    let changed = true;
    while (changed) {
        changed = false;
        Object.values(targetGraph?.nodes ?? {}).forEach((node) => {
            if (descendants.has(node.id) || !descendants.has(node.parentId)) return;
            descendants.add(node.id);
            changed = true;
        });
    }
    return descendants;
}

function removeDeletedTurnVariants(targetGraph, removeIds) {
    if (!targetGraph?.turnRecords || !removeIds?.size) return false;
    const removedByTurn = new Map();
    removeIds.forEach((id) => {
        const node = targetGraph.nodes?.[id];
        if (!node) return;
        const turnId = getNodeTurnId(node);
        if (!removedByTurn.has(turnId)) removedByTurn.set(turnId, []);
        removedByTurn.get(turnId).push(node);
    });
    let changed = false;
    removedByTurn.forEach((removedNodes, turnId) => {
        const record = targetGraph.turnRecords[turnId];
        if (!record || !Array.isArray(record.variants)) return;
        const removedVariantIds = new Set(removedNodes.map((node) => getNodeVariantId(node)));
        const removedSlots = new Set(removedNodes.map((node) => Number(node.swipeIndex)));
        const survivingNodes = Object.values(targetGraph.nodes ?? {}).filter((node) =>
            !removeIds.has(node.id) && getNodeTurnId(node) === turnId);
        if (survivingNodes.length === 0) {
            delete targetGraph.turnRecords[turnId];
            changed = true;
            return;
        }
        const variants = record.variants.filter((variant, index) =>
            !removedVariantIds.has(String(variant?.id ?? ''))
            && !removedSlots.has(index));
        if (variants.length !== record.variants.length) {
            record.variants = variants;
            changed = true;
        }
    });
    return changed;
}

function pruneDeletedGraphNodes(targetGraph, liveIds, deletedNodeIds = []) {
    if (!targetGraph?.nodes) return false;
    const activeIds = new Set(targetGraph.activePath ?? []);
    const roots = new Set(deletedNodeIds.filter((id) => activeIds.has(id) || targetGraph.nodes[id]));
    // A normal message deletion does not report its index. The node IDs on
    // the old active path are the reliable deletion diff: nodes still present
    // in chat (including all surviving swipes) remain live; the missing path
    // nodes are the message(s) removed by SillyTavern.
    activeIds.forEach((id) => {
        if (!liveIds.has(id)) roots.add(id);
    });
    if (roots.size === 0) return false;

    const candidates = new Set();
    roots.forEach((rootId) => {
        if (targetGraph.nodes[rootId]) {
            collectGraphDescendants(targetGraph, rootId).forEach((id) => candidates.add(id));
        }
    });
    if (candidates.size === 0) return false;

    // Keep a surviving message and everything below it. This matters when ST
    // removes one array element: later messages keep their node IDs but their
    // parent shifts past the deleted message. Obsolete siblings/subtrees do
    // not have a live ancestor and are removed.
    const removeIds = new Set();
    candidates.forEach((id) => {
        if (liveIds.has(id)) return;
        if (roots.has(id)) {
            removeIds.add(id);
            return;
        }
        let parentId = targetGraph.nodes[id]?.parentId ?? null;
        while (parentId) {
            // A stale root is the deletion boundary. A live ancestor above
            // that root belongs to the surviving path, but does not make a
            // branch that belonged to the deleted message valid.
            if (roots.has(parentId)) {
                removeIds.add(id);
                return;
            }
            if (liveIds.has(parentId)) return;
            parentId = targetGraph.nodes[parentId]?.parentId ?? null;
        }
        removeIds.add(id);
    });
    if (removeIds.size === 0) return false;

    // Nodes are not the sole canonical representation: turnRecords retain
    // dormant swipe variants for sidecar hydration. Delete both together, or
    // the next ensureTurnRecordNodes() pass will recreate a deleted swipe.
    removeDeletedTurnVariants(targetGraph, removeIds);

    const nearestSurvivingParent = (node) => {
        let parentId = node.parentId ?? null;
        const seen = new Set();
        while (parentId && !seen.has(parentId)) {
            seen.add(parentId);
            if (!removeIds.has(parentId) && targetGraph.nodes[parentId]) return parentId;
            parentId = targetGraph.nodes[parentId]?.parentId ?? null;
        }
        return null;
    };
    Object.values(targetGraph.nodes).forEach((node) => {
        if (removeIds.has(node.id)) return;
        if (removeIds.has(node.parentId)) {
            node.parentId = nearestSurvivingParent(node);
            node.key = getNodeKey(node.parentId, node.sourceIndex, node.swipeIndex, node.content);
        }
    });
    removeIds.forEach((id) => delete targetGraph.nodes[id]);
    targetGraph.activePath = (targetGraph.activePath ?? []).filter((id) => !removeIds.has(id));
    normalizeGraph(targetGraph);
    return true;
}

function reconcileDeletedGraph(targetGraph, chat, deletedSwipeSlots = []) {
    const liveIds = getChatNodeIds(targetGraph, chat);
    const deletedNodeIds = [];
    deletedSwipeSlots.forEach((slot) => {
        const messageIndex = Number(slot?.messageIndex);
        const swipeIndex = Number(slot?.swipeIndex);
        if (!Number.isInteger(messageIndex) || !Number.isInteger(swipeIndex)) return;
        Object.values(targetGraph.nodes).forEach((node) => {
            if (node.sourceIndex === messageIndex && node.swipeIndex === swipeIndex) deletedNodeIds.push(node.id);
        });
    });
    return pruneDeletedGraphNodes(targetGraph, liveIds, deletedNodeIds);
}

function setMessageNodeId(message, swipeIndex, nodeId) {
    if (!message || typeof message !== 'object' || !nodeId) return;
    if (Array.isArray(message.swipes) && message.swipes.length > 0) {
        if (!Array.isArray(message.swipe_info)) {
            message.swipe_info = message.swipes.map(() => ({
                send_date: message.send_date,
                gen_started: void 0,
                gen_finished: void 0,
                extra: {},
            }));
        }
        if (!message.swipe_info[swipeIndex] || typeof message.swipe_info[swipeIndex] !== 'object') {
            message.swipe_info[swipeIndex] = { send_date: message.send_date, extra: {} };
        }
        if (!message.swipe_info[swipeIndex].extra || typeof message.swipe_info[swipeIndex].extra !== 'object') {
            message.swipe_info[swipeIndex].extra = {};
        }
        message.swipe_info[swipeIndex].extra[NODE_ID_FIELD] = nodeId;
        return;
    }
    if (!message.extra || typeof message.extra !== 'object') message.extra = {};
    message.extra[NODE_ID_FIELD] = nodeId;
}

function findNodeByKey(key) {
    return Object.values(graph?.nodes ?? {}).find((node) => node.key === key) ?? null;
}

function findNodeByStructuralSlot(parentId, sourceIndex, swipeIndex, message, groups) {
    const normalizedParentId = parentId ?? null;
    const role = getNodeRole(message);
    const pool = groups
        ? groups.get(siblingKey({ parentId: normalizedParentId, sourceIndex, role })) ?? []
        : Object.values(graph?.nodes ?? {});
    const candidates = pool.filter((node) =>
        node.parentId === normalizedParentId
        && node.sourceIndex === sourceIndex
        && node.swipeIndex === swipeIndex
        && node.role === role);
    // A native swipe occupies one structural slot. Use the slot only when it
    // is unambiguous; legacy duplicate nodes must not be silently conflated.
    return candidates.length === 1 ? candidates[0] : null;
}

function snapshotMessageForSwipe(message, swipeIndex, content, batch) {
    const snapshot = batch ? cloneMessageBody(message) : clone(message) ?? {};
    if (batch) batch.push(snapshot);
    snapshot.mes = content;
    if (Array.isArray(message.swipes) && message.swipes.length > 0) {
        snapshot.swipe_id = swipeIndex;
    }
    // `message.extra` represents whichever swipe happens to be visible at
    // this instant. A tree node, however, must retain the display metadata
    // for *its own* swipe. Without this, saving an edit then jumping to a
    // sibling rebuilt that node with another swipe's old display/source state.
    const swipeExtra = message?.swipe_info?.[swipeIndex]?.extra;
    if (swipeExtra && typeof swipeExtra === 'object') {
        snapshot.extra = {
            ...(snapshot.extra && typeof snapshot.extra === 'object' ? snapshot.extra : {}),
            ...clone(swipeExtra),
        };
    }
    return snapshot;
}

function updateNodeFromMessage(node, message, sourceIndex, swipeIndex, content, variantCount, batch) {
    node.key = getNodeKey(node.parentId, sourceIndex, swipeIndex, content);
    node.content = content;
    node.sourceIndex = sourceIndex;
    node.swipeIndex = swipeIndex;
    node.variantCount = variantCount;
    node.role = getNodeRole(message);
    node.turnId = getNodeTurnId(node);
    node.variantId = getNodeVariantId(node);
    node.name = String(message?.name ?? '');
    node.label = getNodeLabel(message, sourceIndex, swipeIndex, variantCount);
    node.message = snapshotMessageForSwipe(message, swipeIndex, content, batch);
    setMessageNodeId(message, swipeIndex, node.id);
}

function ensureNode(parentId, message, sourceIndex, swipeIndex, content, variantCount, batch) {
    const key = getNodeKey(parentId, sourceIndex, swipeIndex, content);
    const persistedId = getMessageNodeId(message, swipeIndex);
    
    const persistedNode = persistedId ? graph?.nodes?.[persistedId] : null;
    const normalizedParentId = parentId ?? null;
    if (persistedNode
        && persistedNode.sourceIndex === sourceIndex
        && persistedNode.role === getNodeRole(message)
        // A retained ID can shift left after native deletion, but it must
        // still identify either this exact swipe slot or its same content.
        // Otherwise a stale swipe_info ID from another slot would migrate a
        // node across the array and make the tree lose/swallow a swipe.
        && (Number(persistedNode.swipeIndex) === swipeIndex
            || String(persistedNode.content ?? '') === String(content ?? ''))) {
        // Native deletion compacts swipes, so a surviving swipe can move to a
        // lower index while retaining its embedded node ID. The embedded ID is
        // authoritative; preserve it and update its structural slot instead
        // of creating a duplicate node for the shifted swipe.
        persistedNode.parentId = normalizedParentId;
        updateNodeFromMessage(persistedNode, message, sourceIndex, swipeIndex, content, variantCount, batch);
        return persistedNode;
    }
    // The message-level ID is preferred, followed by the exact content key.
    // Some SillyTavern serializers/extensions omit unknown `extra` fields on
    // assistant messages, so the ID may be absent after reload. In that case
    // use the stable parent/depth/swipe slot before creating a new node.
    const existing = findNodeByKey(key)
        ?? findNodeByStructuralSlot(parentId, sourceIndex, swipeIndex, message);
    if (existing) {
        updateNodeFromMessage(existing, message, sourceIndex, swipeIndex, content, variantCount, batch);
        return existing;
    }
    const nodeId = newId();
    setMessageNodeId(message, swipeIndex, nodeId);
    const snapshot = snapshotMessageForSwipe(message, swipeIndex, content, batch);
    const node = {
        id: nodeId,
        key,
        parentId: normalizedParentId,
        sourceIndex,
        depth: parentId && graph.nodes[parentId] ? getNodeDepth(graph.nodes[parentId]) + 1 : 0,
        swipeIndex,
        variantCount,
        role: getNodeRole(message),
        turnId: `turn:${normalizedParentId ?? 'root'}|${Number(sourceIndex) || 0}|${getNodeRole(message)}`,
        variantId: nodeId,
        name: String(message?.name ?? ''),
        label: getNodeLabel(message, sourceIndex, swipeIndex, variantCount),
        content,
        message: snapshot,
        createdAt: Date.now(),
    };
    graph.nodes[node.id] = node;
    return node;
}

// Snapshot the mutable arrays, retaining immutable text by reference. The
// fallback poll can compare unchanged chats without serializing every swipe.
function getChatSignature(chat) {
    return chat.map((message) => ({
        mes: message?.mes,
        swipeId: message?.swipe_id,
        swipes: Array.isArray(message?.swipes) ? message.swipes.slice() : message?.swipes,
        name: message?.name,
        isUser: message?.is_user,
    }));
}

function matchesChat(chat, snapshot) {
    if (!Array.isArray(snapshot) || snapshot.length !== chat.length) return false;
    return chat.every((message, i) => {
        const old = snapshot[i];
        if (old.mes !== message?.mes || old.swipeId !== message?.swipe_id ||
            old.name !== message?.name || old.isUser !== message?.is_user) return false;
        const swipes = message?.swipes;
        return swipes === old.swipes || (Array.isArray(swipes) && swipes.length === old.swipes?.length
            && swipes.every((text, index) => text === old.swipes[index]));
    });
}

export function treeMessageCount(targetGraph = graph) {
    const nodes = targetGraph?.nodes;
    if (!nodes || typeof nodes !== 'object') return 0;
    return Object.values(nodes).filter((node) => Number(node?.sourceIndex) > 0).length;
}

function notifyTreeUpdated() {
    window.dispatchEvent(new CustomEvent('stplus:chat-tree-updated', {
        detail: {
            chatKey: getChatKey(),
            count: treeMessageCount(),
        },
    }));
}


function mergeGeneratedSiblingIntoSwipe(message, parentId, sourceIndex) {
    // Alternate greetings are already native swipes on the first message.
    // They must not be mistaken for generated same-parent replies.
    if (parentId === null && sourceIndex === 0) return false;
    // An existing tree node is the same message being reconciled after an
    // edit, not a newly-generated linear sibling. Its content can legitimately
    // differ from the graph snapshot, so folding it into the prior snapshot
    // would manufacture a native swipe on every edit confirmation.
    if (getMessageNodeId(message, getActiveSwipeIndex(message))) return false;
    // When a user jumps back to a parent and generates a fresh assistant
    // reply, SillyTavern creates a new linear message. If the same parent
    // already has assistant replies in this graph, fold the fresh reply into
    // that turn's native swipe array so it remains vanilla-compatible.
    if (getNodeRole(message) !== 'assistant' || !hasMeaningfulContent(message?.mes)) return false;
    const siblings = Object.values(graph?.nodes ?? {})
        .filter((node) => node.parentId === (parentId ?? null)
            && node.sourceIndex === sourceIndex
            && node.role === 'assistant')
        .sort((a, b) => a.swipeIndex - b.swipeIndex || a.createdAt - b.createdAt);
    if (siblings.length === 0) return false;

    const variants = [];
    const addVariant = (content) => {
        const value = String(content ?? '');
        if (hasMeaningfulContent(value) && !variants.includes(value)) variants.push(value);
    };
    siblings.forEach((node) => addVariant(node.content));
    if (Array.isArray(message?.swipes)) message.swipes.forEach(addVariant);
    addVariant(message.mes);
    if (variants.length < 2) return false;

    const activeContent = String(message.mes ?? '');
    message.swipes = variants;
    message.swipe_id = Math.max(0, variants.lastIndexOf(activeContent));
    return true;
}

function syncGraph(force = false) {
    if (!settings?.branchingChatsEnabled || nativeSwipePending()) return;
    // The chat array is intentionally mutable during generation. Wait for
    // GENERATION_ENDED so streaming/reasoning updates cannot become nodes.
    // Chat-load state must never block this function: some ST paths do not
    // deliver CHAT_LOADED to third-party listeners, and that would leave the
    // next chat permanently blank. The generation guard is sufficient.
    if (generationActive) {
        return;
    }
    const chatKey = getChatKey();
    const chatIdentity = getChatIdentity();
    if (graphHydration?.token === getGraphHydrationToken(chatKey, chatIdentity)) return;
    if (!chatKey) {
        window.clearTimeout(syncTimer);
        window.clearTimeout(persistTimer);
        persistRevision += 1;
        graph = null;
        loadedChatKey = null;
        lastChatSignature = '';
        selectedNodeId = null;
        newChatPending = false;
        chatLoadPending = false;
        loadedChatEventKey = null;
        loadedChatRawKey = null;
        closeWindow();
        document.getElementById(MODULE_BUTTON_ID)?.remove();
        return;
    }
    if (newChatPending || loadedChatKey !== chatIdentity) {
        graph = newChatPending ? createGraph(chatKey) : readStoredGraph(chatKey);
        loadedChatKey = chatIdentity;
        lastChatSignature = '';
        selectedNodeId = null;
        newChatPending = false;
    }
    const chat = getChat();
    const shouldReconcileDeletion = deletionSyncPending;
    if (!force && matchesChat(chat, lastChatSignature) && !shouldReconcileDeletion) {
        refreshMessageSwipeControls();
        return;
    }
    centerActiveNodePending = true;
    if (!graph) graph = createGraph(chatKey);
    graph.chatId = chatKey;
    graph.chatIntegrity = getChatIntegrity();
    if (shouldReconcileDeletion) {
        reconcileDeletedGraph(graph, chat, deletedSwipeSlotsPending);
        deletionSyncPending = false;
        deletedSwipeSlotsPending = [];
    }
    pruneEmptyNodes(graph);
    normalizeGraph(graph);

    let parentId = null;
    const activePath = [];
    chat.forEach((message, sourceIndex) => {
        normalizeLiveSwipeState(message);
        reconcileLiveActiveSwipeContent(message);
        mergeGeneratedSiblingIntoSwipe(message, parentId, sourceIndex);
        const variants = getVariantContents(message);
        const requestedSwipeIndex = Math.min(getActiveSwipeIndex(message), variants.length - 1);
        const activeSwipeIndex = isRepresentableVariant(message, requestedSwipeIndex, variants[requestedSwipeIndex])
            ? requestedSwipeIndex
            : variants.findIndex((content, swipeIndex) => isRepresentableVariant(message, swipeIndex, content));
        let activeNode = null;
        const batch = variants.length > 1 ? [] : null;
        variants.forEach((content, swipeIndex) => {
            if (!isRepresentableVariant(message, swipeIndex, content)) return;
            const node = ensureNode(parentId, message, sourceIndex, swipeIndex, content, variants.length, batch);
            if (swipeIndex === activeSwipeIndex) activeNode = node;
        });
        // Capture once after all stable IDs have been assigned. Siblings read
        // these arrays, while live chat and jump replacements own their copies.
        if (batch?.length) {
            const swipes = clone(message.swipes);
            const info = clone(message.swipe_info);
            for (const snapshot of batch) {
                snapshot.swipes = swipes;
                if (info !== undefined) snapshot.swipe_info = info;
            }
        }
        if (activeNode) {
            activePath.push(activeNode.id);
            parentId = activeNode.id;
        }
    });
    graph.activePath = activePath;
    lastChatSignature = getChatSignature(chat);
    lastEndpointSnapshot = endpointSnapshot(chat);
    rebuildTurnRecords(graph);
    ensureTurnRecordNodes(graph);
    normalizeGraph(graph);
    if (!selectedNodeId || !graph.nodes[selectedNodeId]) selectedNodeId = activePath.at(-1) ?? null;
    schedulePersist();
    render({ centerActiveNode: true });
    refreshMessageSwipeControls();
    notifyTreeUpdated();
}

function getPathToNode(nodeId) {
    const path = [];
    const seen = new Set();
    let node = graph?.nodes?.[nodeId];
    while (node && !seen.has(node.id)) {
        path.unshift(node);
        seen.add(node.id);
        node = node.parentId ? graph.nodes[node.parentId] : null;
    }
    return path;
}

function getLongestAvailablePath(startNode, targetGraph = graph) {
    if (!startNode || !targetGraph?.nodes?.[startNode.id]) return [];

    const ancestry = [];
    const seen = new Set();
    let cursor = startNode;
    while (cursor && !seen.has(cursor.id)) {
        ancestry.unshift(cursor);
        seen.add(cursor.id);
        cursor = cursor.parentId ? targetGraph.nodes[cursor.parentId] : null;
    }

    const childrenByParent = new Map();
    Object.values(targetGraph.nodes).forEach((node) => {
        if (!node.parentId) return;
        const children = childrenByParent.get(node.parentId) ?? [];
        children.push(node);
        childrenByParent.set(node.parentId, children);
    });
    childrenByParent.forEach((children) => children.sort((a, b) =>
        getNodeDepth(a) - getNodeDepth(b)
        || a.sourceIndex - b.sourceIndex
        || a.swipeIndex - b.swipeIndex
        || a.createdAt - b.createdAt
        || a.id.localeCompare(b.id)));

    // Visit each descendant once, retaining the first deepest leaf on ties.
    const pending = [{ node: startNode, depth: 0 }];
    let best = pending[0];
    while (pending.length) {
        const item = pending.pop();
        if (item.depth > best.depth) best = item;
        const children = childrenByParent.get(item.node.id) ?? [];
        for (let i = children.length - 1; i >= 0; i--) {
            if (seen.has(children[i].id)) continue;
            seen.add(children[i].id);
            pending.push({ node: children[i], depth: item.depth + 1 });
        }
    }
    const tail = [];
    for (let node = best.node; node !== startNode; node = targetGraph.nodes[node.parentId]) tail.push(node);
    return ancestry.concat(tail.reverse());
}

function restoreDocumentScroll(scrollPosition) {
    if (!scrollPosition
        || !Number.isFinite(scrollPosition.x)
        || !Number.isFinite(scrollPosition.y)) return;
    if (window.scrollX !== scrollPosition.x || window.scrollY !== scrollPosition.y) {
        window.scrollTo(scrollPosition.x, scrollPosition.y);
    }
    // SillyTavern can update the document scroller directly during chat
    // replacement. Keep both standards-mode and legacy body scrollers in the
    // requested position so the top toolbar cannot be left above the viewport.
    const documentScroller = document.scrollingElement;
    if (documentScroller) {
        documentScroller.scrollLeft = scrollPosition.x;
        documentScroller.scrollTop = scrollPosition.y;
    }
    if (document.body && document.body !== documentScroller) {
        document.body.scrollLeft = scrollPosition.x;
        document.body.scrollTop = scrollPosition.y;
    }
}

function scrollChatToSourceIndex(sourceIndex, documentScroll = null) {
    if (!Number.isInteger(sourceIndex)) return false;
    restoreDocumentScroll(documentScroll);
    const chatElement = document.querySelector('#chat');
    const message = [...document.querySelectorAll('#chat .mes[mesid]')]
        .find((element) => Number(element.getAttribute('mesid')) === sourceIndex);
    if (!(chatElement instanceof HTMLElement) || !(message instanceof HTMLElement)) return false;
    // Scroll only the chat pane. Element.scrollIntoView() can also scroll
    // the document when a chat message is temporarily outside the pane,
    // which moves the top toolbar offscreen after a branch jump/swipe.
    const chatRect = chatElement.getBoundingClientRect();
    const messageRect = message.getBoundingClientRect();
    const centeredOffset = (chatElement.clientHeight - messageRect.height) / 2;
    const delta = (messageRect.top - chatRect.top) - centeredOffset;
    if (Number.isFinite(delta)) chatElement.scrollTop += delta;
    restoreDocumentScroll(documentScroll);
    return true;
}

function captureChatScrollAnchor(sourceIndex, anchorElement = null) {
    if (!Number.isInteger(sourceIndex)) return null;
    const chatElement = document.querySelector('#chat');
    const message = [...document.querySelectorAll('#chat .mes[mesid]')]
        .find((element) => Number(element.getAttribute('mesid')) === sourceIndex);
    if (!(chatElement instanceof HTMLElement) || !(message instanceof HTMLElement)) return null;
    const chatRect = chatElement.getBoundingClientRect();
    const target = anchorElement instanceof HTMLElement && message.contains(anchorElement)
        ? anchorElement
        : message;
    const targetRect = target.getBoundingClientRect();
    const anchorType = target.matches('.stplus-branch-swipe-button')
        ? 'branch'
        : target.matches('.swipe_left, .swipe_right')
            ? 'native'
            : 'message';
    const direction = target.matches('.stplus-branch-swipe-left, .swipe_left')
        ? 'left'
        : target.matches('.stplus-branch-swipe-right, .swipe_right')
            ? 'right'
            : null;
    return {
        sourceIndex,
        relativeTop: targetRect.top - chatRect.top,
        wasAtBottom: Math.abs(chatElement.scrollHeight - chatElement.clientHeight - chatElement.scrollTop) <= 5,
        anchorType,
        direction,
        documentScroll: { x: window.scrollX, y: window.scrollY },
    };
}

function restoreChatScrollAnchor(anchor) {
    if (!anchor || !Number.isInteger(anchor.sourceIndex)) return false;
    restoreDocumentScroll(anchor.documentScroll);
    const chatElement = document.querySelector('#chat');
    const message = [...document.querySelectorAll('#chat .mes[mesid]')]
        .find((element) => Number(element.getAttribute('mesid')) === anchor.sourceIndex);
    if (!(chatElement instanceof HTMLElement) || !(message instanceof HTMLElement)) return false;
    const selector = anchor.anchorType === 'branch' && anchor.direction
        ? `.stplus-branch-swipe-${anchor.direction}`
        : anchor.anchorType === 'native' && anchor.direction
            ? `.swipe_${anchor.direction}`
            : null;
    const target = selector ? message.querySelector(selector) : message;
    // The message can be inserted a frame before its swipe controls. Keep
    // retrying until the exact clicked control exists instead of silently
    // falling back to the message top and losing the user's anchor.
    if (selector && !(target instanceof HTMLElement)) return false;
    const chatRect = chatElement.getBoundingClientRect();
    const targetRect = (target instanceof HTMLElement ? target : message).getBoundingClientRect();
    const delta = (targetRect.top - chatRect.top) - anchor.relativeTop;
    if (Number.isFinite(delta) && Math.abs(delta) > 1) chatElement.scrollTop += delta;
    restoreDocumentScroll(anchor.documentScroll);
    return true;
}

function scheduleChatScrollRestore(anchor, fallbackSourceIndex = null, documentScroll = null, { onComplete = null } = {}) {
    const targetDocumentScroll = anchor?.documentScroll ?? documentScroll;
    const sequence = ++scrollRestoreSequence;
    let attempts = 0;
    let retryTimer = null;
    let maxTimer = null;
    let frame = 0;
    let stableFrames = 0;
    let observer = null;
    let scrollListener = null;
    let scrollHost = null;
    let resolveCompletion = null;
    const completion = new Promise((resolve) => {
        resolveCompletion = resolve;
    });
    const settle = () => {
        if (!resolveCompletion) return;
        resolveCompletion();
        resolveCompletion = null;
    };
    const cleanup = () => {
        if (retryTimer) window.clearTimeout(retryTimer);
        if (maxTimer) window.clearTimeout(maxTimer);
        if (frame) window.cancelAnimationFrame(frame);
        observer?.disconnect();
        if (scrollListener) {
            scrollHost.removeEventListener('scroll', scrollListener);
            scrollHost.removeEventListener('wheel', finish);
            scrollHost.removeEventListener('touchmove', finish);
            scrollHost.removeEventListener('pointerdown', finish);
        }
        retryTimer = null;
        maxTimer = null;
        frame = 0;
        observer = null;
        scrollListener = null;
    };
    const finish = () => {
        if (!resolveCompletion) return;
        cleanup();
        try {
            onComplete?.();
        } catch (error) {
            console.warn('[SillyTavernPlus] Scroll completion callback failed:', error);
        } finally {
            settle();
        }
    };
    const restore = () => {
        if (sequence !== scrollRestoreSequence) {
            cleanup();
            settle();
            return;
        }
        restoreDocumentScroll(targetDocumentScroll);
        const restored = anchor
            ? restoreChatScrollAnchor(anchor)
            : scrollChatToSourceIndex(fallbackSourceIndex, targetDocumentScroll);
        if (restored) {
            // Keep the observer alive for a few frames. This covers the final
            // message-formatting pass without waiting for a quiet period or
            // allowing native auto-scroll to win a race.
            stableFrames += 1;
            if (stableFrames >= 3) finish();
            else frame = window.requestAnimationFrame(restore);
            return;
        }
        stableFrames = 0;
        if (attempts >= 8) {
            finish();
            return;
        }
        attempts += 1;
        retryTimer = window.setTimeout(restore, 80);
    };
    const restoreAfterMutation = () => {
        if (sequence !== scrollRestoreSequence) {
            cleanup();
            settle();
            return;
        }
        stableFrames = 0;
        if (frame) window.cancelAnimationFrame(frame);
        frame = window.requestAnimationFrame(restore);
    };
    const begin = () => {
        const chatElement = document.querySelector('#chat');
        if (chatElement instanceof HTMLElement && typeof MutationObserver === 'function') {
            observer = new MutationObserver(restoreAfterMutation);
            observer.observe(chatElement, { childList: true, subtree: true, characterData: true });
            scrollListener = restoreAfterMutation;
            scrollHost = chatElement;
            for (const event of ['wheel', 'touchmove', 'pointerdown']) {
                chatElement.addEventListener(event, finish, { passive: true });
            }
            chatElement.addEventListener('scroll', scrollListener, { passive: true });
            // The ceiling is only a safety net for a missing target/lifecycle
            // signal. Normal restoration is immediate and event-driven.
            maxTimer = window.setTimeout(finish, 2000);
            restore();
            return;
        }
        frame = window.requestAnimationFrame(restore);
    };
    // Start after the first replacement frame, but do not wait for a quiet
    // period: native auto-scroll is disabled for the operation that requested
    // this restore, so the anchor can be maintained continuously.
    window.requestAnimationFrame?.(() => window.requestAnimationFrame?.(begin));
    return completion;
}

async function navigateToSwipe(node, scrollAnchor = null, onScrollRestored = null) {
    if (!node) return;
    await jumpToSelected(node.id, {
        openLongestBranch: true,
        scrollToNodeId: node.id,
        scrollAnchor,
        onScrollRestored,
    });
}

function createJumpReplacementMessage(node, liveMessage) {
    const record = graph?.turnRecords?.[getNodeTurnId(node)];
    if (record?.variants?.length) {
        const variantIndex = record.variants.findIndex((variant) => variant?.id === getNodeVariantId(node));
        // A keyboard/native-arrow swipe is defined by its numeric position in
        // the message's swipe array. Legacy sidecars can retain an old
        // variant ID after a swipe was deleted or compacted, so resolving the
        // destination by ID first could turn one Left press into a jump over
        // one or more adjacent swipes. The node's current slot is canonical
        // for navigation; use an ID only when that slot is unavailable.
        const swipeIndex = Number(node?.swipeIndex);
        const targetIndex = Number.isInteger(swipeIndex)
            && swipeIndex >= 0
            && swipeIndex < record.variants.length
            ? swipeIndex
            : Math.max(0, variantIndex >= 0 ? variantIndex : 0);
        const replacement = clone(record.base) ?? {};
        replacement.swipes = record.variants.map((variant) => String(variant?.text ?? ''));
        replacement.swipe_id = Math.min(targetIndex, replacement.swipes.length - 1);
        const swipeInfo = record.variants.map((variant) => variant?.swipeInfo);
        if (swipeInfo.some((value) => value !== undefined)) replacement.swipe_info = clone(swipeInfo);
        replacement.mes = replacement.swipes[replacement.swipe_id] ?? String(node?.content ?? '');
        return restoreActiveSwipeDisplayMetadata(replacement);
    }
    // Legacy recovery only: canonical records are populated before navigation.
    const replacement = clone(node?.message) ?? clone(liveMessage) ?? { mes: node?.content ?? '' };
    const targetIndex = Number(node?.swipeIndex);
    if (Array.isArray(liveMessage?.swipes)
        && Number.isInteger(targetIndex)
        && targetIndex >= 0
        && targetIndex < liveMessage.swipes.length
        && String(liveMessage.swipes[targetIndex] ?? '') === String(node?.content ?? '')) {
        replacement.swipes = liveMessage.swipes.map((swipe) => String(swipe ?? ''));
        replacement.swipe_id = targetIndex;
        if (Array.isArray(liveMessage.swipe_info)) replacement.swipe_info = clone(liveMessage.swipe_info);
        replacement.mes = replacement.swipes[targetIndex];
        return restoreActiveSwipeDisplayMetadata(replacement);
    }
    replacement.mes = String(node?.content ?? replacement.mes ?? '');
    return restoreActiveSwipeDisplayMetadata(replacement);
}

function getSelectedNode() {
    return graph?.nodes?.[selectedNodeId] ?? null;
}

function getPreviewText(node) {
    const content = String(node?.content ?? '').trim();
    return content.length > 600 ? `${content.slice(0, 600)}…` : content;
}

function createButton(label, title, onClick, className = '') {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = `menu_button stplus-branching-button ${className}`.trim();
    button.textContent = label;
    button.title = title;
    button.addEventListener('click', onClick);
    return button;
}

function getToolbarHost() {
    const candidates = ['#top-settings-holder', '#top-bar', '#extensionTopBar'];
    return candidates.map((selector) => document.querySelector(selector))
        .find((element) => element instanceof HTMLElement) ?? null;
}

function openWindow() {
    if (!getChatKey()) return;
    if (!panel) createWindow();
    // While the tree is visible, retain the compatibility watcher. It covers
    // older SillyTavern paths that replace the live chat without a lifecycle
    // event; closing the tree returns it to the short-lived recovery mode.
    startChatStateWatcher();
    window.clearTimeout(chatStateWatcherStopTimer);
    restoreTreeView();
    syncGraph(true);
    panel.classList.add('stplus-branching-window-open');
    scheduleActiveNodeCenter();
    render();
}

function closeWindow() {
    panel?.classList.remove('stplus-branching-window-open');
    treePanState = null;
    panel?.querySelector('.stplus-branching-tree')?.classList.remove('stplus-branching-tree-panning');
    // The graph is rebuilt on the next open/load. Clear rendered nodes now so
    // an out-of-order lifecycle event can never leave the previous chat visible.
    clearTreeViewport();
    armChatStateWatcher(1200);
}

function selectNode(nodeId) {
    if (!graph?.nodes?.[nodeId]) return;
    selectedNodeId = nodeId;
    // Keep the clicked DOM node alive. Rebuilding the whole graph here made
    // MovingUI/fronting observers detach the button before the browser could
    // complete the click/double-click sequence.
    updateSelectionPresentation();
}

function sharedPrefix(path, chat, activePath) {
    let count = 0;
    while (count < chat.length && count < path.length && path[count].id === activePath[count]
        && path[count].sourceIndex === count && path[count].swipeIndex === getActiveSwipeIndex(chat[count])
        && path[count].content === chat[count].mes) count++;
    return count;
}

function redrawSuffix(live, chat, prefix, oldLength) {
    const host = document.getElementById('chat');
    if (!prefix || !host || typeof live?.addOneMessage !== 'function'
        || typeof live.swipe?.refresh !== 'function' || host.querySelector('.edit_textarea,[contenteditable="true"]')) return false;
    const rows = [...host.querySelectorAll(':scope > .mes[mesid]')];
    const start = oldLength - rows.length;
    if (!rows.length || prefix <= start || rows.some((row,i) => Number(row.getAttribute('mesid')) !== start + i)) return false;
    // Keep native pagination intact if the new endpoint is outside the loaded range.
    if (start && oldLength !== chat.length) return false;
    const remove = rows.slice(prefix - start);
    if (window.jQuery) window.jQuery(remove).remove();
    else remove.forEach(row => row.remove());
    for (let i = prefix; i < chat.length; i++) {
        live.addOneMessage(chat[i], {forceId:i, scroll:false, showSwipes:false});
    }
    if (prefix === chat.length) rows[prefix - start - 1].classList.add('last_mes');
    live.swipe.refresh(true, false);
    return !!host.querySelector(`:scope > .mes.last_mes[mesid="${chat.length - 1}"]`);
}

async function jumpToSelected(nodeId = selectedNodeId, {
    openLongestBranch = true,
    scrollToNodeId = null,
    scrollAnchor = null,
    onScrollRestored = null,
} = {}) {
    if (nodeId && graph?.nodes?.[nodeId]) selectedNodeId = nodeId;
    if (jumpInProgress || !getChatKey()) return;
    const selected = getSelectedNode();
    const path = openLongestBranch ? getLongestAvailablePath(selected) : getPathToNode(selected?.id);
    const chat = getChat();
    if (!selected || path.length === 0 || !Array.isArray(chat)) return;

    jumpInProgress = true;
    const ownsScrollLock = beginNativeAutoScrollLock();
    let scrollRestoreCompletion = null;
    const jumpButton = panel?.querySelector('[data-action="jump"]');
    if (jumpButton instanceof HTMLButtonElement) jumpButton.disabled = true;
    try {
        const chatKeyBeforeReload = getChatKey();
        const documentScroll = { x: window.scrollX, y: window.scrollY };
        const keepWindowOpen = panel?.classList.contains('stplus-branching-window-open') === true;
        // A branch jump replaces the rendered chat path. Tell the formatted
        // editor to leave its contenteditable state before that replacement,
        // rather than relying on whichever CHAT_* event a ST release emits
        // during reload. This prevents activeEdit from retaining detached DOM.
        window.dispatchEvent(new CustomEvent('stplus-chat-navigation', {
            detail: { reason: 'branch-jump', chatKey: chatKeyBeforeReload },
        }));
        const oldLength = chat.length;
        const prefix = loadedChatKey === getChatIdentity() && !deletionSyncPending && matchesChat(chat, lastChatSignature)
            ? sharedPrefix(path, chat, graph.activePath) : 0;
        const replacement = path.slice(prefix).map((node) => createJumpReplacementMessage(node, chat[node.sourceIndex]));
        // Alternate greetings are native first-message swipes in SillyTavern.
        // Preserve that structure even when jumping to a continuation below
        // the greeting, so subsequent replies remain attached to the swipe.
        const greetingMessage = !prefix && createGreetingSwipeMessage(path[0], chat[0]);
        if (greetingMessage) replacement[0] = greetingMessage;
        chat.splice(prefix, chat.length - prefix, ...replacement);
        selectedNodeId = selected.id;
        pendingSelectionNodeId = selected.id;
        // Persist the new current endpoint before the reload begins.
        graph.activePath = path.map((node) => node.id);
        normalizeGraph(graph);
        lastChatSignature = '';
        const liveContext = getLiveContext();
        let incremental = false;
        try {
            incremental = redrawSuffix(liveContext, chat, prefix, oldLength);
        } catch (error) {
            console.warn('[SillyTavernPlus] Falling back to native chat reload', error);
        }
        if (incremental) {
            lastChatSignature = getChatSignature(chat);
            refreshMessageSwipeControls();
            if (keepWindowOpen) {
                updateSelectionPresentation();
                scheduleActiveNodeCenter();
            }
            window.dispatchEvent(new CustomEvent('stplus:branch-rendered'));
            notifyTreeUpdated();
            const index = graph.nodes[scrollToNodeId]?.sourceIndex ?? selected.sourceIndex;
            scrollRestoreCompletion = scheduleChatScrollRestore(scrollAnchor, index, documentScroll, { onComplete: onScrollRestored });
            writeStoredGraph();
            await Promise.all([scrollRestoreCompletion, saveCurrentChat(liveContext)]);
            if (getChatKey() !== chatKeyBeforeReload) return;
            return true;
        }
        const willReload = typeof liveContext?.reloadCurrentChat === 'function';
        // Mark the reload before saving so lifecycle handlers retain this
        // graph even if SillyTavern emits an event during the save.
        if (willReload) {
            reloadTargetChatKey = chatKeyBeforeReload;
            reloadChatPending = true;
        }
        writeStoredGraph();
        // The selected path and chat_metadata are persisted together. The
        // helper chooses one compatible SillyTavern save API, never both.
        await saveCurrentChat(liveContext);
        if (willReload) {
            try {
                await liveContext.reloadCurrentChat();
            } finally {
                reloadChatPending = false;
            }
        }
        if (getChatKey() !== chatKeyBeforeReload) {
            reloadTargetChatKey = null;
            pendingSelectionNodeId = null;
            return;
        }
        syncGraph(true);
        if (pendingSelectionNodeId && graph?.nodes?.[pendingSelectionNodeId]) selectedNodeId = pendingSelectionNodeId;
        pendingSelectionNodeId = null;
        if (keepWindowOpen) {
            panel?.classList.add('stplus-branching-window-open');
            scheduleActiveNodeCenter();
        }
        render();
        const scrollSourceIndex = (scrollToNodeId && graph?.nodes?.[scrollToNodeId])
            ? graph.nodes[scrollToNodeId].sourceIndex
            : selected.sourceIndex;
        // Keep SillyTavern's auto-scroll override active until the anchor has
        // survived the final redraw frames. Releasing it when reloadCurrentChat
        // resolves is too early: the core can still run its own bottom scroll
        // on the next mutation and undo the requested jump position.
        scrollRestoreCompletion = scheduleChatScrollRestore(
            scrollAnchor,
            scrollSourceIndex,
            documentScroll,
            { onComplete: onScrollRestored },
        );
        await scrollRestoreCompletion;
        window.toastr?.success?.('Jumped to ' + selected.label);
        return true;
    } finally {
        jumpInProgress = false;
        if (ownsScrollLock) endNativeAutoScrollLock();
        if (panel?.classList.contains('stplus-branching-window-open')) updateSelectionPresentation();
    }
}
function createGreetingSwipeMessage(node, currentFirstMessage = null) {
    if (!node
        || node.sourceIndex !== 0
        || node.parentId !== null
        || node.role !== 'assistant'
        || !Array.isArray(node.message?.swipes)
        || node.message.swipes.length === 0) {
        return null;
    }
    const source = clone(node.message) ?? {};
    const swipes = source.swipes.map((swipe) => String(swipe ?? ''));
    const selectedSwipeIndex = Math.min(Math.max(0, Number(node.swipeIndex) || 0), swipes.length - 1);
    const message = clone(currentFirstMessage) ?? source;
    message.swipes = swipes;
    message.swipe_id = selectedSwipeIndex;
    if (Array.isArray(source.swipe_info)) message.swipe_info = clone(source.swipe_info);
    message.mes = swipes[selectedSwipeIndex] ?? String(node.content ?? '');
    if (!Array.isArray(message.swipe_info)) message.swipe_info = [];
    while (message.swipe_info.length < swipes.length) {
        message.swipe_info.push({
            send_date: message.send_date,
            gen_started: void 0,
            gen_finished: void 0,
            extra: {},
        });
    }
    message.swipe_info = message.swipe_info.slice(0, swipes.length);
    return restoreActiveSwipeDisplayMetadata(message);
}

function getExportPath() {
    const selected = getSelectedNode();
    return selected ? getPathToNode(selected.id) : (graph?.activePath ?? []).map((id) => graph.nodes[id]).filter(Boolean);
}

function flattenForExport(node) {
    const message = cloneMessageBody(node?.message);
    message.mes = String(node?.content ?? message.mes ?? '');
    delete message.swipe_id;
    return message;
}

function exportSelectedBranch() {
    if (!getChatKey()) return;
    const path = getExportPath();
    if (path.length === 0) {
        window.toastr?.warning?.('There are no chat messages to export yet.');
        return;
    }
    const metadata = clone(getChatMetadata()) ?? {};
    delete metadata[METADATA_KEY];
    const lines = [JSON.stringify({ chat_metadata: metadata }), ...path.map(flattenForExport).map((message) => JSON.stringify(message))];
    const blob = new Blob([`${lines.join('\n')}\n`], { type: 'application/jsonl' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `${getChatKey().replace(/[^a-z0-9_-]+/gi, '_')}-branch.jsonl`;
    anchor.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    window.toastr?.success?.('Selected branch exported as a vanilla SillyTavern chat.');
}

function getCurrentNodeId() {
    return graph?.activePath?.at(-1) ?? null;
}

function getActiveChatNode(messageIndex, message = getChat()[messageIndex], groups) {
    const swipeIndex = getActiveSwipeIndex(message);
    const nodeId = getMessageNodeId(message, swipeIndex);
    if (nodeId && graph?.nodes?.[nodeId]) return graph.nodes[nodeId];

    // The rendered chat is the authoritative selection after a native arrow
    // changes swipe_id. Do not let a previously selected activePath node win
    // over that live slot: doing so could update the old node with the new
    // text, then make the next arrow appear to skip swipes.
    const parentId = messageIndex > 0 ? graph?.activePath?.[messageIndex - 1] ?? null : null;
    const structuralNode = findNodeByStructuralSlot(parentId, messageIndex, swipeIndex, message, groups);
    if (structuralNode) return structuralNode;

    const activePathNodeId = graph?.activePath?.[messageIndex];
    const activePathNode = activePathNodeId ? graph?.nodes?.[activePathNodeId] : null;
    if (activePathNode
        && activePathNode.sourceIndex === messageIndex
        && Number(activePathNode.swipeIndex) === swipeIndex
        && activePathNode.role === getNodeRole(message)) {
        return activePathNode;
    }
    // Legacy/imported graphs can lack structural slots temporarily. Preserve
    // their existing active-path fallback, but only after every live mapping
    // source above has been exhausted.
    return activePathNode ?? null;
}

function siblingKey(node) {
    return JSON.stringify([node.parentId, node.sourceIndex, node.role]);
}

function indexSiblings(nodes) {
    const groups = new Map();
    for (const node of Object.values(nodes)) {
        const key = siblingKey(node);
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(node);
    }
    for (const group of groups.values()) group.sort((a,b) => a.swipeIndex - b.swipeIndex
        || a.createdAt - b.createdAt || a.id.localeCompare(b.id));
    return groups;
}

function getDepthSiblings(node, groups) {
    if (!node || !graph?.nodes) return [];
    return (groups ?? indexSiblings(graph.nodes)).get(siblingKey(node)) ?? [];
}

function getDepthSiblingIndex(node, siblings = getDepthSiblings(node)) {
    const index = siblings.findIndex((candidate) => candidate.id === node?.id);
    return index >= 0 ? index : 0;
}

function getBranchSwipeAction(node, siblings, direction) {
    if (!node || !Array.isArray(siblings) || siblings.length === 0) return { type: 'none' };
    const index = getDepthSiblingIndex(node, siblings);
    if (direction === 'left' && siblings.length > 1) {
        return { type: 'jump', node: siblings[(index - 1 + siblings.length) % siblings.length] };
    }
    if (direction !== 'right') return { type: 'none' };
    if (index < siblings.length - 1) return { type: 'jump', node: siblings[index + 1] };
    // User turns cannot be generated by the response generator. Chub-style
    // behavior wraps the final user swipe back to the first one instead.
    if (node.role === 'user') {
        return siblings.length > 1 ? { type: 'jump', node: siblings[0] } : { type: 'none' };
    }
    // The final non-user sibling has no existing next swipe. The caller must
    // jump to its parent and ask SillyTavern to generate a new continuation.
    return { type: 'generate' };
}

function getStoredNativeSwipeAction(messageIndex, direction) {
    const message = getChat()[messageIndex];
    const swipes = Array.isArray(message?.swipes) ? message.swipes : [];
    const activeSwipe = getActiveSwipeIndex(message);

    // SillyTavern's local array is the source of truth for adjacent swipes.
    // Let its normal keyboard handler move exactly one index, then reconcile
    // the tree afterwards. The graph is only needed to expose a sibling that
    // is not already represented in the live local swipe array.
    const hasNativeAdjacentSwipe = direction === 'left'
        ? swipes.length > 1
        : activeSwipe < swipes.length - 1;
    if (hasNativeAdjacentSwipe) return null;

    const node = getActiveChatNode(messageIndex);
    if (!node) return null;
    const action = getBranchSwipeAction(node, getDepthSiblings(node), direction);
    // Native right-swipe always grows its local swipes array when a branch
    // jump has reloaded this message as the endpoint. Only intercept an
    // already-stored sibling; leave genuinely new swipes to the native path.
    return action.type === 'jump' && action.node ? { node, action } : null;
}

function refreshLiveSwipeNode(messageIndex) {
    if (nativeSwipePending()) return false;
    const message = getChat()[messageIndex];
    if (!message || !graph?.nodes) return false;
    normalizeLiveSwipeState(message);
    reconcileLiveActiveSwipeContent(message);
    const node = getActiveChatNode(messageIndex, message);
    if (!node) return false;
    const variants = getVariantContents(message);
    const swipeIndex = Math.min(getActiveSwipeIndex(message), Math.max(variants.length - 1, 0));
    const content = String(variants[swipeIndex] ?? message.mes ?? '');
    updateNodeFromMessage(node, message, messageIndex, swipeIndex, content, variants.length);
    return true;
}

function refreshLiveChatNodes() {
    // A stored-branch jump rebuilds the entire selected path, not only the
    // message whose arrow was clicked. Mirror every currently visible path
    // node from the live chat first so an edit to the immediately preceding
    // (or any earlier) message cannot be replaced by an old node snapshot.
    getChat().forEach((message, messageIndex) => {
        if (message) refreshLiveSwipeNode(messageIndex);
    });
}

function createBranchSwipeButton(direction, node, enabled, title) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = `stplus-branch-swipe-button stplus-branch-swipe-${direction} fa-solid fa-chevron-${direction === 'left' ? 'left' : 'right'}`;
    button.dataset.stplusBranchSwipe = direction;
    button.dataset.nodeId = node.id;
    button.disabled = !enabled;
    button.title = title;
    button.setAttribute('aria-label', title);
    return button;
}

function hasUsableNativeSwipeControls(messageElement) {
    const nativeControls = [...messageElement.querySelectorAll('.swipe_left, .swipe_right')];
    // A single visible native action is enough: SillyTavern intentionally
    // hides the unavailable arrow (for example, previous on swipe 1/1).
    return nativeControls.some((control) => {
        if (!(control instanceof HTMLElement) || control.classList.contains('disabled')) return false;
        const style = window.getComputedStyle(control);
        return style.display !== 'none'
            && style.visibility !== 'hidden'
            && style.pointerEvents !== 'none'
            && Number(style.opacity || 1) > 0
            && control.getClientRects().length > 0;
    });
}

function updateSwipeButton(button, nodeId, disabled, title) {
    if (button.dataset.nodeId !== nodeId) button.dataset.nodeId = nodeId;
    if (button.disabled !== disabled) button.disabled = disabled;
    if (button.title !== title) button.title = title;
    if (button.getAttribute('aria-label') !== title) button.setAttribute('aria-label', title);
}

function refreshMessageSwipeControls() {
    const chatElement = document.querySelector('#chat');
    const chat = getChat();
    if (!(chatElement instanceof HTMLElement)) return;
    if (!graph || !Array.isArray(chat) || chat.length === 0) {
        chatElement.querySelectorAll('.stplus-branch-swipe-controls').forEach((controls) => controls.remove());
        return;
    }
    // Native SillyTavern reports GENERATION_STOPPED before it has restored
    // the Send UI. Do not make a new swipe actionable in that handoff gap:
    // invoking regenerate there can leave core's send latch stranded.
    if (!canInteractWithSwipeControls()) {
        waitForSwipeUi();
        chatElement.querySelectorAll('.stplus-branch-swipe-controls').forEach((controls) => controls.remove());
        return;
    }
    stopWaitingForSwipeUi();

    const messageElements = [...chatElement.querySelectorAll(':scope > .mes[mesid]')];
    const liveMessageIds = new Set();
    const siblingGroups = indexSiblings(graph.nodes);
    const branchGenerationAvailable = canStartBranchGeneration();
    const generating = isGenerationInProgress();
    messageElements.forEach((messageElement) => {
        const messageIndex = Number(messageElement.getAttribute('mesid'));
        if (!Number.isInteger(messageIndex) || messageIndex < 0 || messageIndex >= chat.length) return;
        liveMessageIds.add(messageIndex);
        let controls = messageElement.querySelector('.stplus-branch-swipe-controls');
        // The endpoint normally uses SillyTavern's native controls. During a
        // branch-generation redraw those controls can be present but not yet
        // usable, leaving an otherwise valid endpoint without a way to swipe.
        // Keep the branch-aware controls as a temporary fallback in that gap.
        const isEndpoint = messageIndex === chat.length - 1;
        if (isEndpoint && hasUsableNativeSwipeControls(messageElement)) {
            controls?.remove();
            return;
        }

        const node = getActiveChatNode(messageIndex, chat[messageIndex], siblingGroups);
        if (!node) {
            controls?.remove();
            return;
        }
        const siblings = getDepthSiblings(node, siblingGroups);
        const index = getDepthSiblingIndex(node, siblings);
        const hasPrevious = siblings.length > 1;
        const canGenerate = node.role !== 'user'
            && branchGenerationAvailable
            && !generating;
        const rightAction = getBranchSwipeAction(node, siblings, 'right');
        const canGoRight = (canGenerate && rightAction.type === 'generate')
            || rightAction.type === 'jump';
        if (!controls) {
            controls = document.createElement('div');
            controls.className = 'stplus-branch-swipe-controls';
            const left = createBranchSwipeButton('left', node, false, 'Previous swipe at this depth');
            const counter = document.createElement('span');
            counter.className = 'stplus-branch-swipe-counter';
            const right = createBranchSwipeButton('right', node, false, 'Next swipe at this depth');
            controls.append(left, counter, right);
            // Bind each generated control directly. SillyTavern can replace
            // message containers during redraws, so a document-level
            // delegated listener is not reliable for these buttons.
            left.addEventListener('click', handleBranchSwipeClick);
            right.addEventListener('click', handleBranchSwipeClick);
            messageElement.appendChild(controls);
        }
        const left = controls.querySelector('.stplus-branch-swipe-left');
        const counter = controls.querySelector('.stplus-branch-swipe-counter');
        const right = controls.querySelector('.stplus-branch-swipe-right');
        if (left instanceof HTMLButtonElement) {
            updateSwipeButton(left, node.id, !hasPrevious, hasPrevious ? 'Previous swipe at this depth' : 'No previous swipe at this depth');
        }
        const count = `${index + 1}/${Math.max(1, siblings.length)}`;
        if (counter && counter.textContent !== count) counter.textContent = count;
        if (right instanceof HTMLButtonElement) {
            const title = node.role !== 'user' && !branchGenerationAvailable
                ? 'Connect an API to generate a new swipe'
                : siblings.length > 1
                    ? (index < siblings.length - 1 ? 'Next swipe at this depth' : node.role === 'user' ? 'Cycle to first swipe at this depth' : 'Generate a new swipe at this depth')
                    : node.role === 'user' ? 'No alternate swipe at this depth' : 'Generate a new swipe at this depth';
            updateSwipeButton(right, node.id, !canGoRight, title);
        }
    });

    // Remove controls left behind by a partial/virtualized chat redraw.
    chatElement.querySelectorAll('.stplus-branch-swipe-controls').forEach((controls) => {
        const messageElement = controls.closest('.mes[mesid]');
        const messageIndex = Number(messageElement?.getAttribute('mesid'));
        if (!messageElement || !liveMessageIds.has(messageIndex)
            || (messageIndex === chat.length - 1 && hasUsableNativeSwipeControls(messageElement))) controls.remove();
    });
}

let branchSwipeInProgress = false;
let pendingNativeSwipeScrollAnchor = null;

function requestBranchGenerationStreamFollow(follow) {
    window.dispatchEvent(new CustomEvent('stplus:stream-follow-request', {
        detail: { follow: follow === true, reason: 'branch-swipe-generation' },
    }));
}

async function generateFromPreviousAssistant(node, scrollAnchor = null) {
    const liveContext = getLiveContext();
    if (!node || node.role === 'user' || typeof liveContext?.generate !== 'function') return;
    if (!canStartBranchGeneration(liveContext)) {
        window.toastr?.warning?.('Connect an API before generating a new swipe.');
        return;
    }
    const anchor = scrollAnchor ?? captureChatScrollAnchor(node.sourceIndex);
    const followNewStream = anchor?.wasAtBottom === true;
    pendingBranchGenerationScrollAnchor = anchor;

    // An alternate greeting is already a native swipe slot. Let
    // SillyTavern's own swipe implementation create the next slot so its
    // swipe_info/reasoning/media bookkeeping remains intact.
    if (node.parentId === null && node.sourceIndex === 0 && typeof liveContext?.swipe?.right === 'function') {
        // The native swipe itself may stream/redraw the message. Defer the
        // anchor until MESSAGE_SWIPED reconciliation so generation cannot
        // pull the view back to the bottom after an early restore.
        await jumpToSelected(node.id, { openLongestBranch: false, scrollToNodeId: node.id });
        pendingNativeSwipeScrollAnchor = anchor;
        if (!nativeSwipeScrollLockHeld) {
            nativeSwipeScrollLockHeld = beginNativeAutoScrollLock();
        }
        const currentChat = getChat();
        if (currentChat.length > 0) {
            requestBranchGenerationStreamFollow(followNewStream);
            await getLiveContext().swipe.right(null, { forceMesId: currentChat.length - 1 });
        }
        return;
    }

    const parent = graph?.nodes?.[node.parentId];
    if (!parent) return;
    // Jumping to the parent truncates the visible continuation. Use native
    // regenerate mode to append the replacement reply. Unlike normal mode,
    // it neither reads nor clears #send_textarea, so a draft cannot become an
    // unintended user message merely because the user requested a swipe.
    // Do not restore before the new response starts streaming. SillyTavern's
    // generation redraw otherwise wins once, then the final restore wins
    // again, producing the visible jump-to-bottom/jump-back oscillation.
    await jumpToSelected(parent.id, { openLongestBranch: false, scrollToNodeId: parent.id });
    try {
        requestBranchGenerationStreamFollow(followNewStream);
        await generateBranchReply(getLiveContext());
    } finally {
        // GENERATION_ENDED is the normal cleanup path, but Generate() can
        // resolve early on older/API-specific paths without emitting it.
        // The promise has settled here, so do not leave the branch controls
        // permanently disabled.
        generationActive = false;
        scheduleSettledSwipeControlRefresh();
        // The outer branch-swipe lock must cover the restore as well as the
        // generation. Otherwise the core can re-enable bottom scrolling in
        // the gap between the API promise settling and the anchor restore.
        await scheduleChatScrollRestore(anchor, node.sourceIndex);
    }
}

export async function generateBranchReply(liveContext) {
    if (typeof liveContext?.generate !== 'function') return;
    await liveContext.generate('regenerate');
}

async function handleBranchSwipe(button, scrollAnchor = null) {
    if (branchSwipeInProgress || !canInteractWithSwipeControls()) return;
    const node = graph?.nodes?.[button?.dataset?.nodeId];
    if (!node) return;
    // Do not let the normal debounced edit sync race a user who confirms an
    // edit and immediately swipes. The live chat is now authoritative.
    if (deletionSyncPending || !matchesChat(getChat(), lastChatSignature)) syncGraph(true);
    const currentNode = graph?.nodes?.[button?.dataset?.nodeId];
    if (!currentNode) return;
    // The endpoint ordinarily uses SillyTavern's own controls. This handler
    // also supports the short-lived endpoint fallback rendered while native
    // controls are unavailable after a branch-generation redraw.
    const siblings = getDepthSiblings(currentNode);
    const direction = button.dataset.stplusBranchSwipe;
    const action = getBranchSwipeAction(currentNode, siblings, direction);

    branchSwipeInProgress = true;
    const ownsScrollLock = beginNativeAutoScrollLock();
    try {
        if (action.type === 'jump' && action.node) {
            await navigateToSwipe(action.node, scrollAnchor);
        } else if (action.type === 'generate') {
            await generateFromPreviousAssistant(currentNode, scrollAnchor);
        }
    } finally {
        if (ownsScrollLock) {
            if (shouldDeferBranchScrollUnlock(action.type)) {
                deferredBranchScrollLocks += 1;
            } else {
                endNativeAutoScrollLock();
            }
        }
        branchSwipeInProgress = false;
        refreshMessageSwipeControls();
    }
}

function handleBranchSwipeClick(event) {
    const button = event.currentTarget instanceof HTMLButtonElement
        ? event.currentTarget
        : event.target instanceof Element
            ? event.target.closest('.stplus-branch-swipe-button')
            : null;
    if (!(button instanceof HTMLButtonElement) || button.disabled) return;
    event.preventDefault();
    event.stopPropagation();
    const sourceIndex = Number(button.closest('.mes[mesid]')?.getAttribute('mesid'));
    void handleBranchSwipe(button, captureChatScrollAnchor(sourceIndex, button));
}

function hasAvailableContinuation(node) {
    return Boolean(node && graph?.nodes && Object.values(graph.nodes).some((candidate) => candidate.parentId === node.id));
}

function reconcileNativeSwipe() {
    const scrollAnchor = pendingNativeSwipeScrollAnchor;
    pendingNativeSwipeScrollAnchor = null;
    if (nativeSwipePending() || isGenerationInProgress()) {
        pendingNativeSwipeScrollAnchor = scrollAnchor;
        scheduleNativeSwipeReconciliation();
        return;
    }
    // A native swipe can be completed without GENERATION_ENDED. Clear the
    // module's advisory fence once SillyTavern's own generation state is
    // settled, then rebuild from the authoritative chat/swipe_id objects.
    generationActive = false;
    syncGraph(true);
    const currentNodeId = getCurrentNodeId();
    const currentNode = graph?.nodes?.[currentNodeId];
    if (!currentNode || !hasAvailableContinuation(currentNode)) {
        scheduleChatScrollRestore(scrollAnchor, currentNode?.sourceIndex ?? null, null, {
            onComplete: releaseNativeSwipeScrollLock,
        });
        return;
    }
    // Native swiping only changes the selected message. If that swipe already
    // has a stored continuation, open the longest continuation exactly as a
    // tree jump does, while retaining the swiped message as the scroll target.
    void navigateToSwipe(currentNode, scrollAnchor, releaseNativeSwipeScrollLock)
        .catch((error) => {
            console.warn('[SillyTavernPlus] Native swipe reconciliation failed:', error);
        })
        .finally(() => {
            // A failed reload or an API-specific lifecycle path must not leave
            // the user's normal auto-scroll setting disabled indefinitely.
            releaseNativeSwipeScrollLock();
        });
}

function scheduleNativeSwipeReconciliation() {
    window.clearTimeout(nativeSwipeReconcileTimer);
    nativeSwipeReconcileTimer = window.setTimeout(() => {
        nativeSwipeReconcileTimer = null;
        reconcileNativeSwipe();
    }, SWIPE_SYNC_DELAY);
}

function handleNativeSwipeClick(event) {
    if (!(event.target instanceof Element)
        || event.target.closest('.stplus-branch-swipe-button')) return;
    const swipeControl = event.target.closest('#chat .swipe_left, #chat .swipe_right');
    if (!swipeControl) return;
    // Native endpoint arrows can paint before the Send control comes back.
    // Stop this early click at capture phase so it cannot open a second
    // regeneration while core still owns the previous stopped request.
    if (!canInteractWithSwipeControls()) {
        event.preventDefault();
        event.stopImmediatePropagation();
        scheduleSettledSwipeControlRefresh();
        return;
    }
    const sourceIndex = Number(swipeControl.closest('.mes[mesid]')?.getAttribute('mesid'));
    const direction = swipeControl.matches('.swipe_left') ? 'left' : 'right';
    // SillyTavern updates the live message and its native swipe array when an
    // edit is confirmed. The tree is intentionally debounced for ordinary
    // edits, but a user can swipe before that debounce runs. Refresh it at
    // the interception boundary so a stored-branch jump is built from the
    // edited live message, rather than from the stale node snapshot.
    if (Number.isInteger(sourceIndex)) {
        // A stopped/failed request can leave the module's advisory fence set
        // after SillyTavern has already restored its native arrows. The live
        // UI is authoritative at this point, so do not let that old fence
        // preserve a stale tree snapshot.
        if (!isGenerationInProgress()) generationActive = false;
        if (deletionSyncPending || !matchesChat(getChat(), lastChatSignature)) {
            refreshLiveChatNodes();
            syncGraph(true);
        }
    }
    const storedSwipe = Number.isInteger(sourceIndex)
        ? getStoredNativeSwipeAction(sourceIndex, direction)
        : null;
    if (storedSwipe) {
        // SillyTavern's endpoint arrow does not know that a sibling retained
        // in our branch tree is an existing swipe after a branch reload. Stop
        // its overswipe generation and navigate the stored sibling exactly as
        // the branch-aware controls do.
        event.preventDefault();
        event.stopImmediatePropagation();
        if (branchSwipeInProgress || isGenerationInProgress()) return;
        const anchor = captureChatScrollAnchor(sourceIndex, swipeControl);
        branchSwipeInProgress = true;
        const ownsScrollLock = beginNativeAutoScrollLock();
        void navigateToSwipe(storedSwipe.action.node, anchor)
            .catch((error) => console.warn('[SillyTavernPlus] Stored native swipe navigation failed:', error))
            .finally(() => {
                if (ownsScrollLock) endNativeAutoScrollLock();
                branchSwipeInProgress = false;
                refreshMessageSwipeControls();
            });
        return;
    }
    pendingNativeSwipeScrollAnchor = captureChatScrollAnchor(sourceIndex, swipeControl);
    if (pendingNativeSwipeScrollAnchor && !nativeSwipeScrollLockHeld) {
        nativeSwipeScrollLockHeld = beginNativeAutoScrollLock();
    }
    scheduleNativeSwipeReconciliation();
}

function updateSelectionPresentation() {
    if (!panel || !graph) return;
    const currentNodeId = getCurrentNodeId();
    panel.querySelectorAll('.stplus-branching-node').forEach((button) => {
        const nodeId = button.dataset.nodeId;
        const node = graph.nodes[nodeId];
        if (!node) return;
        const isSelected = nodeId === selectedNodeId;
        const isActive = nodeId === currentNodeId;
        if (button.classList.contains('stplus-branching-node-selected') === isSelected
            && button.classList.contains('stplus-branching-node-active') === isActive) return;
        renderedNodes.delete(button);
        button.classList.toggle('stplus-branching-node-selected', isSelected);
        button.classList.toggle('stplus-branching-node-active', isActive);
        button.title = (isActive ? 'Current chat message\n' : '') + (isSelected ? 'Selected for preview/jump\n' : '') + node.label + '\n' + getPreviewText(node);
        button.setAttribute('aria-label', node.label + (isActive ? ' (current chat message)' : '') + (isSelected ? ' (selected)' : ''));
    });
    const selected = getSelectedNode();
    const previewTitle = panel.querySelector('.stplus-branching-preview-title');
    const previewText = panel.querySelector('.stplus-branching-preview-text');
    const jumpButton = panel.querySelector('[data-action="jump"]');
    if (previewTitle) previewTitle.textContent = selected ? selected.label + (selected.variantCount > 1 ? ' · swipe ' + (selected.swipeIndex + 1) + '/' + selected.variantCount : '') : 'Select a message node';
    if (previewText) previewText.textContent = selected ? (getPreviewText(selected) || '(empty message)') : 'Click a node to preview its message. Double-click or use Jump to Here to make it the active chat path.';
    if (jumpButton instanceof HTMLButtonElement) jumpButton.disabled = !selected;
}

function getNodeIdFromEvent(event) {
    const target = event.target instanceof Element ? event.target.closest('.stplus-branching-node') : null;
    return target instanceof HTMLButtonElement && panel?.querySelector('.stplus-branching-node-layer')?.contains(target)
        ? target.dataset.nodeId
        : null;
}

function handleNodeLayerPointerDown(event) {
    if (event.button !== 0) return;
    const nodeId = getNodeIdFromEvent(event);
    if (!nodeId) return;
    // Select on the first reliable primary-pointer event. This avoids losing
    // selection when another extension cancels the later compatibility click.
    event.stopPropagation();
    selectNode(nodeId);
}

function handleNodeLayerPointerUp(event) {
    const nodeId = getNodeIdFromEvent(event);
    if (!nodeId) return;
    // Some extensions cancel the compatibility click event after pointer-up.
    // Select here as a fallback without preventing the browser's click.
    event.stopPropagation();
    selectNode(nodeId);
}

function handleNodeLayerClick(event) {
    const nodeId = getNodeIdFromEvent(event);
    if (!nodeId) return;
    event.preventDefault();
    event.stopPropagation();
    selectNode(nodeId);
}

function handleNodeLayerDoubleClick(event) {
    const nodeId = getNodeIdFromEvent(event);
    if (!nodeId) return;
    event.preventDefault();
    event.stopPropagation();
    selectNode(nodeId);
    void jumpToSelected(nodeId, { scrollToNodeId: nodeId });
}

const renderedNodes = new WeakMap();
function createNodeButton(node, position, query, metrics) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'stplus-branching-node';
    button.dataset.nodeId = node.id;
    button.dataset.sourceIndex = String(node.sourceIndex);
    button.dataset.swipeIndex = String(node.swipeIndex);
    if (Number(node.sourceIndex) === 0) button.dataset.greetingText = node.content;
    button.style.left = `${position.x}px`;
    button.style.top = `${position.y}px`;
    button.style.width = `${metrics.nodeSize}px`;
    button.style.height = `${metrics.nodeSize}px`;
    button.style.fontSize = `${metrics.nodeFontSize}px`;
    const isSelected = node.id === selectedNodeId;
    // Only the final node is the currently visible message. Earlier nodes
    // remain in the path but do not receive the solid active fill.
    const isActive = node.id === getCurrentNodeId();
    button.classList.toggle('stplus-branching-node-selected', isSelected);
    button.classList.toggle('stplus-branching-node-active', isActive);
    const matches = !query || `${node.label} ${node.name} ${node.content}`.toLowerCase().includes(query);
    button.classList.toggle('stplus-branching-node-search-match', Boolean(query && matches));
    button.title = `${isActive ? 'Current chat message\\n' : ''}${isSelected ? 'Selected for preview/jump\\n' : ''}${node.label}\\n${getPreviewText(node)}`;
    button.setAttribute('aria-label', `${node.label}${isActive ? ' (current chat message)' : ''}${isSelected ? ' (selected)' : ''}`);
    button.textContent = node.role === 'user' ? 'U' : node.role === 'system' ? 'S' : 'A';
    return button;
}

function render({ centerActiveNode = false, zoomAnchor = null, zoomFocus = null } = {}) {
    if (!panel?.classList.contains('stplus-branching-window-open') || !graph) return;
    const nodeLayer = panel.querySelector('.stplus-branching-node-layer');
    const edgeLayer = panel.querySelector('.stplus-branching-edge-layer');
    const treeCanvas = panel.querySelector('.stplus-branching-tree-canvas');
    const previewTitle = panel.querySelector('.stplus-branching-preview-title');
    const previewText = panel.querySelector('.stplus-branching-preview-text');
    const jumpButton = panel.querySelector('[data-action="jump"]');
    const status = panel.querySelector('.stplus-branching-status');
    if (!(nodeLayer instanceof HTMLElement) || !(edgeLayer instanceof SVGElement) || !(treeCanvas instanceof HTMLElement)) return;

    const buttons = new Map([...nodeLayer.children].filter(el => el.dataset.nodeId).map(el => [el.dataset.nodeId, el]));
    const edges = new Map([...edgeLayer.children].map(el => [el.dataset.child, el]));
    const nodes = Object.values(graph.nodes).sort((a, b) => getNodeDepth(a) - getNodeDepth(b) || a.createdAt - b.createdAt);
    const metrics = getTreeLayoutMetrics();
    const query = String(panel.querySelector('.stplus-branching-search')?.value ?? '').trim().toLowerCase();
    const children = new Map(nodes.map((node) => [node.id, []]));
    const roots = [];
    nodes.forEach((node) => {
        if (node.parentId && children.has(node.parentId)) children.get(node.parentId).push(node);
        else roots.push(node);
    });
    const compareNodes = (a, b) => a.createdAt - b.createdAt || a.sourceIndex - b.sourceIndex || a.swipeIndex - b.swipeIndex || a.id.localeCompare(b.id);
    children.forEach((items) => items.sort(compareNodes));
    roots.sort(compareNodes);
    const positions = new Map();
    let canvasWidth = 720;
    let canvasHeight = 300;
    let leafIndex = 0;
    const laidOut = new Set();
    const layoutNode = (node) => {
        if (!node || laidOut.has(node.id)) return positions.get(node.id)?.x ?? 0;
        laidOut.add(node.id);
        const nodeChildren = children.get(node.id) ?? [];
        let x;
        if (nodeChildren.length === 0) {
            x = metrics.horizontalPadding + metrics.nodeRadius + leafIndex * metrics.leafSpacing;
            leafIndex += 1;
        } else {
            const childPositions = nodeChildren.map(layoutNode);
            x = childPositions.reduce((sum, value) => sum + value, 0) / childPositions.length;
        }
        const position = { x, y: metrics.verticalPadding + metrics.nodeRadius + getNodeDepth(node) * metrics.levelSpacing };
        positions.set(node.id, position);
        canvasWidth = Math.max(canvasWidth, position.x + metrics.nodeSize + metrics.horizontalPadding);
        canvasHeight = Math.max(canvasHeight, position.y + metrics.nodeRadius + metrics.verticalPadding);
        return x;
    };
    roots.forEach(layoutNode);
    // Include any disconnected legacy nodes that were not reachable from a root.
    nodes.forEach(layoutNode);
    nodes.forEach((node) => {
        const position = positions.get(node.id);
        if (!position) return;
        const old = buttons.get(node.id);
        buttons.delete(node.id);
        const stamp = [node.content, node.label, node.name, node.role, node.sourceIndex, node.swipeIndex,
            position.x, position.y, metrics.nodeSize, metrics.nodeFontSize, query,
            node.id === selectedNodeId, node.id === getCurrentNodeId()];
        const previous = renderedNodes.get(old);
        if (previous && stamp.every((value, i) => value === previous[i])) return;
        const button = createNodeButton(node, position, query, metrics);
        renderedNodes.set(button, stamp);
        if (old) old.replaceWith(button);
        else nodeLayer.appendChild(button);
    });
    buttons.forEach(button => button.remove());
    edgeLayer.setAttribute('width', String(canvasWidth));
    edgeLayer.setAttribute('height', String(canvasHeight));
    nodeLayer.style.width = `${canvasWidth}px`;
    nodeLayer.style.height = `${canvasHeight}px`;
    nodes.forEach((node) => {
        if (!node.parentId || !positions.has(node.parentId)) return;
        const start = positions.get(node.parentId);
        const end = positions.get(node.id);
        const existing = edges.get(node.id);
        edges.delete(node.id);
        const coords = [start.x, start.y, end.x, end.y, metrics.nodeRadius].join(',');
        if (existing?.dataset.coords === coords) return;
        const line = existing ?? document.createElementNS('http://www.w3.org/2000/svg', 'line');
        line.dataset.child = node.id;
        line.dataset.coords = coords;
        line.setAttribute('x1', String(start.x + metrics.nodeRadius));
        line.setAttribute('y1', String(start.y));
        line.setAttribute('x2', String(end.x + metrics.nodeRadius));
        line.setAttribute('y2', String(end.y));
        line.setAttribute('vector-effect', 'non-scaling-stroke');
        line.classList.add('stplus-branching-edge');
        if (!existing) edgeLayer.appendChild(line);
    });
    edges.forEach(line => line.remove());

    const selected = getSelectedNode();
    if (previewTitle) previewTitle.textContent = selected ? `${selected.label}${selected.variantCount > 1 ? ` · swipe ${selected.swipeIndex + 1}/${selected.variantCount}` : ''}` : 'Select a message node';
    if (previewText) previewText.textContent = selected ? (getPreviewText(selected) || '(empty message)') : 'Click a node to preview its message. Double-click or use Jump to Here to make it the active chat path.';
    if (jumpButton instanceof HTMLButtonElement) jumpButton.disabled = !selected;
    if (status) status.textContent = `${nodes.length} message node${nodes.length === 1 ? '' : 's'}`;
    treeCanvas.style.width = `${canvasWidth}px`;
    treeCanvas.style.height = `${canvasHeight}px`;
    if (zoomAnchor && zoomFocus && applyTreeZoomAnchor(zoomAnchor, zoomFocus, metrics)) {
        // The requested cursor anchor owns this render; do not recenter it.
    }
    else if (centerActiveNode || centerActiveNodePending) {
        if (centerActiveNodeView(positions)) centerActiveNodePending = false;
    }
    else if (!treeViewInitialized) centerTreeView();
    else applyTreeViewTransform();
}

function createWindow() {
    panel = document.createElement('section');
    panel.id = WINDOW_ID;
    panel.className = 'stplus-branching-window';
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-label', 'SillyTavernPlus chat tree');

    const header = document.createElement('div');
    header.className = 'stplus-branching-header';
    const title = document.createElement('h3');
    title.textContent = 'Chat Tree';
    const status = document.createElement('small');
    status.className = 'stplus-branching-status';
    const close = createButton('×', 'Close chat tree', closeWindow, 'stplus-branching-close');
    close.setAttribute('aria-label', 'Close chat tree');
    header.append(title, status, close);

    const controls = document.createElement('div');
    controls.className = 'stplus-branching-controls';
    const search = document.createElement('input');
    search.type = 'search';
    search.className = 'stplus-branching-search';
    search.placeholder = 'Search messages…';
    search.title = 'Highlight matches in messages, speakers, or greeting tags';
    search.addEventListener('input', render);
    const jump = createButton('Jump to Here', 'Make the selected node the active chat path', jumpToSelected);
    jump.dataset.action = 'jump';
    jump.classList.add('stplus-branching-preview-jump');
    const exportButton = createButton('Export Branch', 'Export the selected path as a vanilla SillyTavern JSONL chat', exportSelectedBranch);
    const zoomOut = createButton('−', 'Zoom out', () => setTreeZoom(treeZoom / 1.2));
    zoomOut.classList.add('stplus-branching-zoom-button');
    const zoomReadout = document.createElement('output');
    zoomReadout.className = 'stplus-branching-zoom-readout';
    zoomReadout.title = 'Current tree zoom';
    zoomReadout.textContent = '100%';
    const zoomIn = createButton('+', 'Zoom in', () => setTreeZoom(treeZoom * 1.2));
    zoomIn.classList.add('stplus-branching-zoom-button');
    const fit = createButton('Fit Tree', 'Show the entire tree', fitTreeView);
    const center = createButton('Center Active', 'Center the currently active message', scheduleActiveNodeCenter);
    controls.append(search, zoomOut, zoomReadout, zoomIn, fit, center, exportButton);

    const tree = document.createElement('div');
    tree.className = 'stplus-branching-tree';
    tree.addEventListener('wheel', handleTreeWheel, { passive: false });
    tree.addEventListener('pointerdown', handleTreePointerDown);
    tree.addEventListener('pointermove', handleTreePointerMove);
    tree.addEventListener('pointerup', finishTreePan);
    tree.addEventListener('pointercancel', finishTreePan);
    const treeCanvas = document.createElement('div');
    treeCanvas.className = 'stplus-branching-tree-canvas';
    const edgeLayer = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    edgeLayer.classList.add('stplus-branching-edge-layer');
    const nodeLayer = document.createElement('div');
    nodeLayer.className = 'stplus-branching-node-layer';
    // Delegate node events from the persistent layer. Individual node
    // buttons are replaced when the graph is rebuilt, but this layer is not.
    nodeLayer.addEventListener('pointerdown', handleNodeLayerPointerDown);
    nodeLayer.addEventListener('pointerup', handleNodeLayerPointerUp);
    nodeLayer.addEventListener('click', handleNodeLayerClick);
    nodeLayer.addEventListener('dblclick', handleNodeLayerDoubleClick);
    treeCanvas.append(edgeLayer, nodeLayer);
    tree.append(treeCanvas);

    const preview = document.createElement('div');
    preview.className = 'stplus-branching-preview';
    const previewHeader = document.createElement('div');
    previewHeader.className = 'stplus-branching-preview-header';
    const previewTitle = document.createElement('strong');
    previewTitle.className = 'stplus-branching-preview-title';
    const previewText = document.createElement('p');
    previewText.className = 'stplus-branching-preview-text';
    const previewActions = document.createElement('div');
    previewActions.className = 'stplus-branching-preview-actions';
    previewActions.appendChild(jump);
    previewHeader.append(previewTitle, previewActions);
    preview.append(previewHeader, previewText);
    panel.append(header, controls, tree, preview);
    document.body.appendChild(panel);
}

function installButton() {
    const host = getToolbarHost();
    if (!(host instanceof HTMLElement)) return;
    let button = document.getElementById(MODULE_BUTTON_ID);
    if (!(button instanceof HTMLButtonElement)) {
        button = createButton('', 'Open SillyTavernPlus chat tree', openWindow, 'stplus-branching-toolbar-button');
        button.id = MODULE_BUTTON_ID;
    }
    button.className = 'drawer stplus-branching-toolbar-button';
    button.title = 'Open SillyTavernPlus chat tree';
    button.setAttribute('aria-label', 'Open SillyTavernPlus chat tree');
    button.innerHTML = '<span class="drawer-icon fa-solid fa-code-branch fa-fw closedIcon" aria-hidden="true"></span>';
    if (button.parentElement !== host) host.appendChild(button);
}

function bindEvents() {
    if (listenersBound) return;
    const liveContext = getLiveContext();
    const eventTypeSources = [context?.eventTypes, liveContext?.eventTypes]
        .filter((value) => value && typeof value === 'object');
    const eventSources = [...new Set([context?.eventSource, liveContext?.eventSource]
        .filter((value) => value && typeof value.on === 'function'))];
    const scheduleSync = (delay = SYNC_DELAY) => {
        if (!settings?.branchingChatsEnabled) return;
        armChatStateWatcher();
        scheduleGraphSync(true, delay);
    };
    const onGenerationStarted = () => {
        generationActive = true;
        nativeGenerationUiSettling = true;
        window.clearTimeout(syncTimer);
        refreshMessageSwipeControls();
    };
    const onGenerationEnded = () => {
        generationActive = false;
        scheduleSync(0);
        refreshMessageSwipeControls();
        if (deferredBranchScrollLocks > 0) {
            const anchor = pendingBranchGenerationScrollAnchor;
            pendingBranchGenerationScrollAnchor = null;
            // Keep the core setting disabled through the terminal render, then
            // restore the exact clicked swipe control before handing normal
            // auto-scroll ownership back to SillyTavern.
            scheduleChatScrollRestore(anchor, anchor?.sourceIndex ?? null, null, {
                onComplete: releaseDeferredBranchScrollLocks,
            });
        }
        scheduleSettledSwipeControlRefresh();
    };
    const onSafeChatMutation = () => {
        if (!generationActive) scheduleSync(0);
    };
    const onMessageDeleted = () => {
        // MESSAGE_DELETED carries the post-delete chat length, not the
        // deleted message index. syncGraph compares the old active path with
        // the surviving message node IDs to identify the removed node.
        deletionSyncPending = true;
        if (!generationActive) scheduleSync(0);
    };
    const onSwipeDeleted = (detail) => {
        const payload = detail?.detail ?? detail;
        const messageIndex = Number(payload?.messageId);
        const swipeIndex = Number(payload?.swipeId);
        if (Number.isInteger(messageIndex) && Number.isInteger(swipeIndex)) {
            deletedSwipeSlotsPending.push({ messageIndex, swipeIndex });
            // Keep a malformed/repeated event burst from growing without
            // bound while still retaining every distinct deletion in a tick.
            deletedSwipeSlotsPending = deletedSwipeSlotsPending.slice(-32);
        }
        deletionSyncPending = true;
        // Native deleteSwipe() has already compacted swipes/swipe_info before
        // it emits this event. Reconcile the canonical tree immediately,
        // before MESSAGE_SWIPED, DOM mutation, or a button click can ask the
        // tree to repopulate native swipes from a stale sibling node.
        //
        // A live generation is the sole exception: its message object is not
        // stable yet, so retain the pending slot and reconcile at the normal
        // settled lifecycle boundary instead.
        if (!generationActive && graph) {
            reconcileDeletedGraph(graph, getChat(), deletedSwipeSlotsPending);
            deletionSyncPending = false;
            deletedSwipeSlotsPending = [];
            lastChatSignature = '';
            schedulePersist();
        }
        if (!generationActive) scheduleSync(0);
    };
    const onSwipe = () => {
        // The event fires after SillyTavern updates swipe_id, but not every
        // release delivers a matching generation-ended event. Reconcile from
        // the settled DOM/state boundary so native arrows and keyboard swipes
        // cannot leave the tree on the previous swipe.
        scheduleNativeSwipeReconciliation();
    };
    const onChatChanged = (chatId) => {
        // Generation state belongs to the chat that was being generated.
        // Reset it on a chat transition even if ST's generation-ended event
        // was delayed or was not delivered to third-party listeners.
        generationActive = false;
        // CHAT_CHANGED is the stable lifecycle signal available across ST
        // releases. CHAT_LOADED is not present in every release and may be
        // delivered before or after this callback. Invalidate the watcher
        // cache here: otherwise it can already contain the new chat state,
        // see no change after we clear the graph, and leave the panel blank.
        window.clearTimeout(syncTimer);
        window.clearTimeout(persistTimer);
        persistRevision += 1;
        deletionSyncPending = false;
        deletedSwipeSlotsPending = [];
        observedChatState = '';
        const eventChatKey = normalizeChatKey(chatId);
        noteLifecycleChatKey(eventChatKey);
        const currentChatKey = getChatKey();
        const wasOpen = panel?.classList.contains('stplus-branching-window-open') === true;
        if (currentChatKey) reopenAfterChatLoad = reopenAfterChatLoad || wasOpen;
        else reopenAfterChatLoad = false;

        const currentChatIdentity = getChatIdentity();
        // Retain state only when the loaded handler and this event agree. The
        // normal path below clears the viewport immediately, then the state
        // watcher or CHAT_LOADED rebuilds it from the newly active chat.
        const chatWasLoaded = eventChatKey !== null
            && currentChatKey === eventChatKey
            && loadedChatRawKey === eventChatKey
            && currentChatIdentity !== null
            && loadedChatEventKey === currentChatIdentity;
        chatLoadPending = false;
        if (chatWasLoaded) {
            // The loaded-chat handler already selected the new graph. Keep
            // the panel open state and refresh the viewport in this event too
            // because ST emits CHAT_CHANGED immediately afterward.
            if (!graph || loadedChatKey !== currentChatIdentity) {
                graph = null;
                loadedChatKey = null;
                lastChatSignature = '';
            }
            if (getChatKey() === eventChatKey) syncGraph(true);
            if (reopenAfterChatLoad) {
                panel?.classList.add('stplus-branching-window-open');
                scheduleActiveNodeCenter();
            }
            render();
            reopenAfterChatLoad = false;
            return;
        }

        closeWindow();
        reloadTargetChatKey = null;
        loadedChatEventKey = null;
        loadedChatRawKey = null;
        graph = null;
        loadedChatKey = null;
        lastChatSignature = '';
        selectedNodeId = null;
        pendingSelectionNodeId = null;
        if (currentChatKey) {
            installButton();
            // This is deliberately scheduled even when CHAT_LOADED exists:
            // older/current ST paths can omit it for chat-browser actions.
            scheduleSync(250);
        } else {
            chatLoadPending = false;
            loadedChatEventKey = null;
            loadedChatRawKey = null;
            // The event can arrive during the neutral/loading part of a
            // profile-backed chat switch. Leave the module alive and let the
            // state/DOM watchers install it once metadata or the chat ID is
            // available. A genuinely closed chat is handled by those same
            // watchers once both signals are empty.
            scheduleSync(250);
        }
    };

    const onChatCreated = () => {
        // A newly created chat cannot still be streaming the previous chat.
        generationActive = false;
        // A fresh chat can emit CHAT_CREATED after CHAT_LOADED and
        // CHAT_CHANGED. In that order the graph is already the new chat's
        // graph; clearing it here would restore the stale-viewport bug.
        // CHAT_CREATED can be emitted after the chat state has already
        // changed. Invalidate the watcher cache for the same reason as
        // CHAT_CHANGED, and let the settled state decide what to load.
        observedChatState = '';
        const currentChatKey = getChatKey();
        const currentChatIdentity = getChatIdentity();
        const chatWasLoaded = currentChatIdentity !== null
            && loadedChatRawKey === currentChatKey
            && loadedChatEventKey === currentChatIdentity;
        if (chatWasLoaded) {
            newChatPending = false;
            chatLoadPending = false;
            installButton();
            syncGraph(true);
            if (reopenAfterChatLoad) {
                panel?.classList.add('stplus-branching-window-open');
                scheduleActiveNodeCenter();
            }
            render();
            reopenAfterChatLoad = false;
            return;
        }

        newChatPending = true;
        deletionSyncPending = false;
        deletedSwipeSlotsPending = [];
        reloadTargetChatKey = null;
        chatLoadPending = false;
        window.clearTimeout(syncTimer);
        window.clearTimeout(persistTimer);
        persistRevision += 1;
        reopenAfterChatLoad = panel?.classList.contains('stplus-branching-window-open') === true;
        closeWindow();
        graph = null;
        loadedChatKey = null;
        lastChatSignature = '';
        selectedNodeId = null;
        pendingSelectionNodeId = null;
        if (getChatKey()) {
            installButton();
            scheduleSync(250);
        } else {
            chatLoadPending = false;
            document.getElementById(MODULE_BUTTON_ID)?.remove();
        }
    };

    const onChatLoaded = async (detail) => {
        // CHAT_LOADED replaces the chat object and metadata. Clear transient
        // state from the previous chat before the authoritative rebuild below.
        generationActive = false;
        // CHAT_LOADED is the authoritative point: chat and chat_metadata have
        // been replaced and SillyTavern has finished loading the file.
        const keepWindowOpen = reopenAfterChatLoad
            || panel?.classList.contains('stplus-branching-window-open') === true;
        reopenAfterChatLoad = keepWindowOpen;
        chatLoadPending = false;
        observedChatState = '';
        window.clearTimeout(syncTimer);
        const eventChatKey = getLifecycleChatKey(detail);
        noteLifecycleChatKey(eventChatKey);
        const currentChatKey = getChatKey();
        const currentChatIdentity = getChatIdentity();
        loadedChatEventKey = currentChatIdentity;
        loadedChatRawKey = currentChatKey;
        if (!currentChatKey) {
            graph = null;
            loadedChatKey = null;
            lastChatSignature = '';
            selectedNodeId = null;
            newChatPending = false;
            reopenAfterChatLoad = false;
            closeWindow();
            document.getElementById(MODULE_BUTTON_ID)?.remove();
            return;
        }
        const isSameChatReload = reloadChatPending
            || (reloadTargetChatKey && currentChatKey === reloadTargetChatKey);
        if (!isSameChatReload) {
            deletionSyncPending = false;
            deletedSwipeSlotsPending = [];
            graph = null;
            loadedChatKey = null;
        }
        lastChatSignature = '';
        installButton();
        const loadIdentity = getChatIdentity();
        if (!graph) graph = readStoredGraph(currentChatKey);
        // The chat header carries only the compact index. Load the normalized
        // message/swipe records before the first authoritative render when
        // the browser-local recovery mirror is unavailable.
        await loadGraphSidecar(graph);
        if (getChatIdentity() !== loadIdentity || getChatKey() !== currentChatKey) return;
        loadedChatKey = loadIdentity;
        // Build the new graph now, while the chat file and metadata are
        // authoritative. This runs even if the branch window is hidden.
        syncGraph(true);
        if (keepWindowOpen) {
            panel?.classList.add('stplus-branching-window-open');
            scheduleActiveNodeCenter();
        }
        render();
    };

    const onChatDeleted = (deletedChat) => {
        generationActive = false;
        // Deleting an unrelated chat from the chat browser must not discard
        // the tree for the chat that is still open. ST versions differ in
        // whether this event carries a string ID or an object, so only treat
        // it as unrelated when an explicit ID is available.
        const deletedChatId = typeof deletedChat === 'string'
            ? deletedChat
            : deletedChat?.chatId ?? deletedChat?.chat_id ?? deletedChat?.id;
        const currentChatId = getChatKey();
        if (deletedChatId && currentChatId && String(deletedChatId) !== currentChatId) return;
        newChatPending = false;
        reloadTargetChatKey = null;
        chatLoadPending = false;
        loadedChatEventKey = null;
        loadedChatRawKey = null;
        window.clearTimeout(syncTimer);
        window.clearTimeout(persistTimer);
        persistRevision += 1;
        observedChatState = '';
        closeWindow();
        graph = null;
        loadedChatKey = null;
        lastChatSignature = '';
        selectedNodeId = null;
        pendingSelectionNodeId = null;
        noteLifecycleChatKey(null);
        document.getElementById(MODULE_BUTTON_ID)?.remove();
    };
    const on = (name, handler) => {
        const eventNames = [...new Set(eventTypeSources
            .map((eventTypes) => eventTypes[name])
            .filter(Boolean))];
        eventSources.forEach((eventSource) => {
            eventNames.forEach((eventName) => eventSource.on(eventName, handler));
        });
    };
    on('GENERATION_STARTED', onGenerationStarted);
    on('GENERATION_ENDED', onGenerationEnded);
    // Stopping a stream is a terminal event for ST+ tree synchronization.
    // Native SillyTavern remains the sole owner of its Send/Stop controls.
    on('GENERATION_STOPPED', () => {
        onGenerationEnded();
    });
    on('CHAT_CHANGED', onChatChanged);
    on('CHAT_CREATED', onChatCreated);
    on('CHAT_LOADED', onChatLoaded);
    on('CHAT_DELETED', onChatDeleted);
    // Connection Manager applies a profile asynchronously. In that window
    // it can replace API-related context objects without emitting a chat
    // event, so give the chat lifecycle a fresh reconciliation opportunity.
    const onContextReady = () => {
        observedChatState = '';
        window.clearTimeout(syncTimer);
        scheduleSync(0);
    };
    on('CONNECTION_PROFILE_LOADED', onContextReady);
    on('APP_READY', onContextReady);
    on('MAIN_API_CHANGED', onContextReady);
    on('MESSAGE_SENT', onSafeChatMutation);
    on('MESSAGE_SWIPED', onSwipe);
    on('MESSAGE_UPDATED', onSafeChatMutation);
    on('MESSAGE_EDITED', onSafeChatMutation);
    on('MESSAGE_DELETED', onMessageDeleted);
    on('MESSAGE_SWIPE_DELETED', onSwipeDeleted);
    // SillyTavern's native swipe event is not exposed consistently across
    // releases/API modes. The DOM click is the stable fallback for arrow
    // swipes; branch-aware controls opt out so they do not reconcile twice.
    document.addEventListener('click', handleNativeSwipeClick, true);
    // MESSAGE_RECEIVED is deliberately not used: SillyTavern can emit it
    // while a streamed response is still being assembled.
    listenersBound = true;
}

export function initialize(stContext, stSettings) {
    context = stContext;
    settings = stSettings;
    createWindow();
    bindEvents();
    armChatStateWatcher(5000);
    if (settings?.branchingChatsEnabled) startChatDomWatcher();
}

export function refresh() {
    if (!settings?.branchingChatsEnabled) {
        chatDomWatcher?.disconnect();
        stopWaitingForSwipeUi();
        chatDomWatcher = null;
        window.clearTimeout(chatDomSyncTimer);
        window.clearTimeout(chatStateWatcherStopTimer);
        window.clearTimeout(chatStateWatcher?.timer);
        chatStateWatcher = null;
        closeWindow();
        document.getElementById(MODULE_BUTTON_ID)?.remove();
        return;
    }
    startChatDomWatcher();
    if (!getChatKey()) {
        chatLoadPending = false;
        closeWindow();
        document.getElementById(MODULE_BUTTON_ID)?.remove();
        return;
    }
    installButton();
    armChatStateWatcher();
    centerActiveNodePending = true;
    syncGraph();
    render();
    refreshMessageSwipeControls();
}

export {
    createGraph,
    getVariantContents,
    getActiveSwipeIndex,
    getLongestAvailablePath,
    compactGraph,
    hydrateGraph,
    getSidecarName,
    getTreeLayoutMetrics,
};
