const BOTTOM_TOLERANCE = 5;

let context = null;
let followStream = false;
let listenersBound = false;
let observer = null;
let scrollFrame = 0;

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
            getLiveContext()?.scrollChatToBottom?.();
        });
    });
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
    on('GENERATION_STARTED', () => {
        followStream = isAtBottom();
        if (followStream) followChatLayout();
    });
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

    const chat = getChatElement();
    chat?.addEventListener('scroll', () => {
        // A programmatic bottom scroll preserves following; a genuine user
        // scroll away from bottom immediately opts out for this stream.
        if (followStream && !isAtBottom()) followStream = false;
    }, { passive: true });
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

