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

function isReasoningMutation(mutation) {
    const target = mutation.target instanceof Element ? mutation.target : mutation.target?.parentElement;
    if (target?.closest?.('.mes_reasoning_details, .mes_reasoning, .mes_reasoning_header')) return true;
    return Array.from(mutation.addedNodes ?? []).some((node) => node instanceof Element
        && (node.matches?.('.mes_reasoning_details, .mes_reasoning, .mes_reasoning_header')
            || node.querySelector?.('.mes_reasoning_details, .mes_reasoning, .mes_reasoning_header')));
}

function followReasoningLayout(force = false) {
    if (!followStream) return;
    if (scrollFrame) window.cancelAnimationFrame(scrollFrame);
    // ReasoningHandler updates several nested nodes. Scroll after that batch
    // has committed, rather than before the new "Thought for…" header affects
    // the message height and trips SillyTavern's 5px manual-scroll threshold.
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
    });
    const finish = () => {
        if (followStream) followReasoningLayout(true);
        followStream = false;
    };
    on('GENERATION_ENDED', finish);
    on('GENERATION_STOPPED', finish);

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
        if (followStream && mutations.some(isReasoningMutation)) followReasoningLayout();
    });
    observer.observe(document.body, { childList: true, subtree: true, characterData: true });
}

export function initialize(stContext) {
    context = stContext;
    bindEvents();
    installObserver();
}

