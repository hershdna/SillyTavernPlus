const BOTTOM_TOLERANCE = 5;
const USER_SCROLL_INTENT_MS = 1000;

let context = null;
let followStream = false;
let listenersBound = false;
let observer = null;
let scrollFrame = 0;
let sendStartedAtBottom = false;
let programmaticScrollFrame = 0;
let userScrollIntentUntil = 0;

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
            // Core can dispatch the resulting scroll event after a later
            // layout pass. Keep that programmatic event from looking like the
            // user manually opted out of stream following.
            programmaticScrollFrame = window.requestAnimationFrame(() => {
                programmaticScrollFrame = 0;
            });
            getLiveContext()?.scrollChatToBottom?.();
        });
    });
}

function rememberBottomBeforeSend(event) {
    const target = event?.target instanceof Element ? event.target : null;
    const isSendButton = target?.closest?.('#send_but, #send_button');
    const isPlainEnter = event?.type === 'keydown'
        && event.key === 'Enter'
        && !event.shiftKey
        && !event.ctrlKey
        && !event.altKey
        && !event.metaKey
        && target?.closest?.('#send_textarea');
    if (isSendButton || isPlainEnter) sendStartedAtBottom = isAtBottom();
}

function startFollowingStream() {
    // The generation event can arrive after the new user message or Thought
    // UI has increased #chat's height. Prefer the position captured at the
    // actual send gesture so that UI insertion is never misread as a manual
    // user scroll away from the bottom.
    // A branch swipe can explicitly opt into following before SillyTavern
    // emits GENERATION_STARTED. Preserve that request instead of replacing it
    // with the temporarily non-bottom position left by the branch jump.
    followStream = followStream || sendStartedAtBottom || isAtBottom();
    sendStartedAtBottom = false;
    if (followStream) followChatLayout();
}

function requestStreamFollowing(event) {
    // Branch generation does not begin with a compose-box send gesture: it
    // replaces the visible continuation, then asks SillyTavern to regenerate.
    // Treat that operation as an explicit request to follow the new stream so
    // the first generated content cannot start below the viewport.
    if (!event?.detail?.force && !isAtBottom()) return;
    followStream = true;
    sendStartedAtBottom = false;
    followChatLayout(true);
}

function noteUserScrollIntent() {
    // Scroll events do not identify their origin. In particular, browsers can
    // deliver one after a layout shift or a delayed native bottom scroll. Only
    // allow a real user scroll gesture to opt out of stream following.
    userScrollIntentUntil = Date.now() + USER_SCROLL_INTENT_MS;
}

function hasUserScrollIntent() {
    return Date.now() <= userScrollIntentUntil;
}

function handleChatScroll() {
    if (followStream && !programmaticScrollFrame && hasUserScrollIntent() && !isAtBottom()) {
        followStream = false;
    }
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
    const finish = () => {
        if (followStream) followChatLayout(true);
        followStream = false;
    };
    on('GENERATION_ENDED', finish);
    on('GENERATION_STOPPED', finish);
    // These events make the initial user-message insertion explicit. The
    // observer below also covers APIs that render without emitting one of them.
    on('MESSAGE_SENT', followChatLayout);
    on('USER_MESSAGE_RENDERED', followChatLayout);
    on('CHARACTER_MESSAGE_RENDERED', followChatLayout);
    on('MESSAGE_UPDATED', followChatLayout);
    window.addEventListener?.('stplus:stream-follow-request', requestStreamFollowing);

    const chat = getChatElement();
    chat?.addEventListener('scroll', handleChatScroll, { passive: true });
    chat?.addEventListener('wheel', noteUserScrollIntent, { passive: true });
    chat?.addEventListener('touchstart', noteUserScrollIntent, { passive: true });
    chat?.addEventListener('pointerdown', noteUserScrollIntent, { passive: true });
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

