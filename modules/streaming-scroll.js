const BOTTOM_TOLERANCE = 5;
const USER_SCROLL_INTENT_MS = 1000;

let context = null;
let followStream = false;
let listenersBound = false;
let observer = null;
let scrollFrame = 0;
let sendStartedAtBottom = false;
let programmaticScrollUntil = 0;
let userScrollIntentUntil = 0;
let scrollbarPointerId = null;
let streamFollowSuppressed = false;
let stoppedGenerationRecoveryTimer = 0;

function getLiveContext() {
    try {
        return globalThis.SillyTavern?.getContext?.() ?? context;
    } catch {
        return context;
    }
}

function getChatElement() {
    const chat = document.getElementById('chat');
    return chat instanceof HTMLElement ? chat : null;
}

function isAtBottom(chat = getChatElement()) {
    if (!chat) return false;
    return Math.abs(chat.scrollHeight - chat.clientHeight - chat.scrollTop) <= BOTTOM_TOLERANCE;
}

function isChatLayoutMutation(mutation) {
    const target = mutation.target instanceof Element ? mutation.target : mutation.target?.parentElement;
    if (target?.closest?.('#chat')) return true;
    return Array.from(mutation.addedNodes ?? []).some((node) => {
        const element = node instanceof Element ? node : node.parentElement;
        return element?.closest?.('#chat');
    });
}

function followChatLayout(force = false) {
    if (!followStream) return;
    if (scrollFrame) window.cancelAnimationFrame(scrollFrame);
    // Send, stream, and reasoning UI each change chat height at different
    // points in the generation lifecycle. Scroll after their layout batch has
    // committed, rather than letting the new height trip SillyTavern's 5px
    // manual-scroll threshold before the next native auto-scroll runs.
    scrollFrame = window.requestAnimationFrame(() => {
        scrollFrame = window.requestAnimationFrame(() => {
            scrollFrame = 0;
            if (!force && !followStream) return;
            const chat = getChatElement();
            if (!chat) return;
            // Do not delegate this to SillyTavern's scrollChatToBottom(). That
            // method is itself guarded by its stale "was at bottom" snapshot,
            // precisely the snapshot that becomes false when Thought/reasoning
            // UI appears before the first stream token. Once we have elected
            // to follow, directly own the scroll position until the user makes
            // an actual scrolling gesture.
            programmaticScrollUntil = Date.now() + 250;
            chat.scrollTop = chat.scrollHeight;
        });
    });
}

function rememberBottomBeforeSend(event) {
    const target = event?.target instanceof Element ? event.target : null;
    const isSendButton = target?.closest?.('#send_but, #send_button');
    const isChatGenerationControl = event?.type === 'pointerdown'
        && target?.closest?.('#chat .mes, #chat .swipe_left, #chat .swipe_right');
    const isPlainEnter = event?.type === 'keydown'
        && event.key === 'Enter'
        && !event.shiftKey
        && !event.ctrlKey
        && !event.altKey
        && !event.metaKey
        && target?.closest?.('#send_textarea');
    // Capture before any native handler inserts a user message, Thought UI,
    // or a regenerated swipe. The same baseline works for Send, regenerate,
    // and prior-message swipe generation.
    if (isSendButton || isChatGenerationControl || isPlainEnter) {
        streamFollowSuppressed = false;
        sendStartedAtBottom = isAtBottom();
    }
}

function startFollowingStream() {
    // The generation event can arrive after the new user message or Thought
    // UI has increased #chat's height. Prefer the position captured at the
    // actual send gesture so that UI insertion is never misread as a manual
    // user scroll away from the bottom.
    // A branch swipe can explicitly opt into following before SillyTavern
    // emits GENERATION_STARTED. Preserve that request instead of replacing it
    // with the temporarily non-bottom position left by the branch jump.
    if (streamFollowSuppressed) {
        sendStartedAtBottom = false;
        return;
    }
    followStream = followStream || sendStartedAtBottom || isAtBottom();
    sendStartedAtBottom = false;
    if (followStream) followChatLayout();
}

function followOutgoingMessage() {
    // MESSAGE_SENT/USER_MESSAGE_RENDERED may precede GENERATION_STARTED.
    // Start the direct follower here when the user sent from the bottom so
    // the outgoing message, Thought UI, and the first assistant content all
    // share one continuous scroll session.
    if (sendStartedAtBottom) followStream = true;
    if (followStream) followChatLayout(true);
}

function requestStreamFollowing(event) {
    // Branch generation does not begin with a compose-box send gesture: it
    // replaces the visible continuation, then asks SillyTavern to regenerate.
    // Treat that operation as an explicit request to follow the new stream so
    // the first generated content cannot start below the viewport.
    // A branch jump can make the truncated chat *look* bottom-aligned even
    // when the user initiated the swipe from the middle of the old branch.
    // Honor the pre-jump state carried by branching-chats instead of using
    // that misleading post-jump geometry.
    if (event?.detail?.follow !== true) {
        streamFollowSuppressed = true;
        followStream = false;
        sendStartedAtBottom = false;
        return;
    }
    streamFollowSuppressed = false;
    followStream = true;
    sendStartedAtBottom = false;
    followChatLayout(true);
}

function noteUserScrollIntent() {
    // Scroll events do not identify their origin. In particular, browsers can
    // deliver one after a layout shift or a delayed native bottom scroll. Only
    // allow a real user *scroll* gesture to opt out of stream following.
    // Do not use pointerdown here: message actions and swipe buttons live in
    // #chat, so merely clicking Generate used to immediately disable stream
    // following before the first generated layout was rendered.
    userScrollIntentUntil = Date.now() + USER_SCROLL_INTENT_MS;
}

function stopFollowingForUserScroll() {
    // A wheel/touch gesture or scrollbar press is unambiguously a request to
    // take control of the viewport.  Merely remembering the gesture was not
    // sufficient: a direct follower frame may already be queued and could run
    // after the gesture, including immediately after GENERATION_ENDED.  Cancel
    // it synchronously so neither this module nor completion can steal the
    // viewport back from the user.
    noteUserScrollIntent();
    followStream = false;
    if (scrollFrame) {
        window.cancelAnimationFrame(scrollFrame);
        scrollFrame = 0;
    }
}

function hasUserScrollIntent() {
    return Date.now() <= userScrollIntentUntil;
}

function isScrollbarPointer(event, chat = getChatElement()) {
    if (!chat || event?.button !== 0) return false;
    const rect = chat.getBoundingClientRect?.();
    if (!rect || !Number.isFinite(event.clientX)) return false;
    const scrollbarWidth = Math.max(12, (chat.offsetWidth || rect.width) - (chat.clientWidth || 0));
    return event.clientX >= rect.right - scrollbarWidth;
}

function beginScrollbarDrag(event) {
    if (!isScrollbarPointer(event)) return;
    scrollbarPointerId = event.pointerId ?? null;
    stopFollowingForUserScroll();
}

function continueScrollbarDrag(event) {
    if (scrollbarPointerId === null || event?.pointerId !== scrollbarPointerId) return;
    stopFollowingForUserScroll();
}

function endScrollbarDrag(event) {
    if (scrollbarPointerId !== null && event?.pointerId === scrollbarPointerId) {
        scrollbarPointerId = null;
    }
}

function handleChatScroll() {
    if (followStream && Date.now() > programmaticScrollUntil && hasUserScrollIntent() && !isAtBottom()) {
        followStream = false;
    }
}

function finishFollowingStream() {
    // The last stream layout mutation has already been handled by the
    // observer. Never force a final scroll here: if the user moved away from
    // the bottom, completion must leave their viewport exactly where it is.
    followStream = false;
    streamFollowSuppressed = false;
}

function needsStoppedGenerationUiRecovery(generating, stopVisible) {
    // A real active request owns a visible Stop control. If Stop has already
    // disappeared but the native generating latch remains set after an abort,
    // the request has no UI path left to clear itself.
    return generating === true && stopVisible === false;
}

function scheduleStoppedGenerationUiRecovery() {
    window.clearTimeout(stoppedGenerationRecoveryTimer);
    stoppedGenerationRecoveryTimer = window.setTimeout(async () => {
        const body = document.body;
        const stop = document.getElementById('mes_stop');
        const stopVisible = stop instanceof HTMLElement
            && window.getComputedStyle?.(stop).display !== 'none';
        if (!needsStoppedGenerationUiRecovery(body?.dataset?.generating === 'true', stopVisible)) return;
        // This is intentionally a terminal-state repair, never a generation
        // control. It only runs after ST itself emitted GENERATION_STOPPED and
        // hid Stop, which is the native impossible state that strands Enter
        // and Send after an aborted request.
        const core = await import('/script.js');
        core.activateSendButtons?.();
    }, 350);
}

function bindEvents() {
    if (listenersBound) return;
    const liveContext = getLiveContext();
    const eventSources = [...new Set([context?.eventSource, liveContext?.eventSource]
        .filter((source) => source && typeof source.on === 'function'))];
    const eventTypeSources = [context?.eventTypes, liveContext?.eventTypes]
        .filter((types) => types && typeof types === 'object');
    const on = (name, handler) => {
        const eventNames = [...new Set(eventTypeSources.map((types) => types[name]).filter(Boolean))];
        eventSources.forEach((source) => eventNames.forEach((eventName) => source.on(eventName, handler)));
    };
    on('GENERATION_STARTED', startFollowingStream);
    on('GENERATION_ENDED', finishFollowingStream);
    on('GENERATION_STOPPED', () => {
        finishFollowingStream();
        scheduleStoppedGenerationUiRecovery();
    });
    // These events make the initial user-message insertion explicit. The
    // observer below also covers APIs that render without emitting one of them.
    on('MESSAGE_SENT', followOutgoingMessage);
    on('USER_MESSAGE_RENDERED', followOutgoingMessage);
    on('CHARACTER_MESSAGE_RENDERED', followChatLayout);
    on('MESSAGE_UPDATED', followChatLayout);
    window.addEventListener?.('stplus:stream-follow-request', requestStreamFollowing);

    const chat = getChatElement();
    chat?.addEventListener('scroll', handleChatScroll, { passive: true });
    chat?.addEventListener('wheel', stopFollowingForUserScroll, { passive: true });
    chat?.addEventListener('touchmove', stopFollowingForUserScroll, { passive: true });
    chat?.addEventListener('pointerdown', beginScrollbarDrag, { passive: true });
    chat?.addEventListener('pointermove', continueScrollbarDrag, { passive: true });
    chat?.addEventListener('pointerup', endScrollbarDrag, { passive: true });
    chat?.addEventListener('pointercancel', endScrollbarDrag, { passive: true });
    // Capture before SillyTavern's send handlers mutate #chat. Keyboard
    // coverage handles Enter-to-send; pointer coverage handles the button.
    document.addEventListener('pointerdown', rememberBottomBeforeSend, true);
    document.addEventListener('keydown', rememberBottomBeforeSend, true);
    listenersBound = true;
}

function installObserver() {
    if (observer || typeof MutationObserver !== 'function') return;
    observer = new MutationObserver((mutations) => {
        if (followStream && mutations.some(isChatLayoutMutation)) followChatLayout();
    });
    const chat = getChatElement();
    if (chat) observer.observe(chat, { childList: true, subtree: true, characterData: true });
}

export function initialize(stContext) {
    context = stContext;
    bindEvents();
    installObserver();
}

