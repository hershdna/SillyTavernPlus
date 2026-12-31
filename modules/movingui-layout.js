// Native MovingUI scales its live rectangles synchronously in the window
// resize handler, then queues a settings save. Give that handler a working
// copy. Keep normal pointer gestures and explicit saves on the real state.
let context;
let settings;
let lifetime;
let pending;
let presetSave = false;
const temporary = new WeakMap();
const dimensions = ['left', 'top', 'right', 'bottom', 'width', 'height'];

function detachPreset() {
    const power = context?.powerUserSettings;
    if (!lifetime || !power?.movingUIState || pending) return;
    // Native preset selection and saving both share the preset's object.
    power.movingUIState = structuredClone(power.movingUIState);
}

function finishResize() {
    if (!pending) return;
    const { power, saved, working, fallback } = pending;
    pending = null;
    clearTimeout(fallback);
    // A reset or preset switch during dispatch takes priority.
    if (power.movingUIState !== working) return;
    power.movingUIState = saved;
    for (const [id, rect] of Object.entries(saved)) {
        if (!rect || typeof rect !== 'object') continue;
        temporary.set(rect, { original: { ...rect }, scaled: working[id] });
    }
}

function beginResize() {
    finishResize();
    const power = context?.powerUserSettings;
    const saved = power?.movingUIState;
    if (!power?.movingUI || !saved || context.isMobile?.()) return;
    const working = {};
    for (const [id, rect] of Object.entries(saved)) {
        // Native scaling uses the previous viewport as its baseline. Reuse
        // the last temporary rectangle unless a user changed that panel.
        const previous = temporary.get(rect);
        const unchanged = previous && dimensions.every(key => rect[key] === previous.original[key]);
        working[id] = { ...(unchanged ? previous.scaled : rect) };
    }
    // Even a synchronous settings save during dispatch gets the real layout.
    Object.defineProperty(working, 'toJSON', { value: () => saved });
    pending = { power, saved, working, fallback: setTimeout(finishResize, 0) };
    power.movingUIState = working;
}

// ST installs its scaling handler through jQuery. Window listeners at the
// event target can run in registration order even with capture enabled.
// Bracket jQuery's dispatch itself, leaving other resize handlers intact.
function protectResize(signal) {
    const special = window.jQuery?.event?.special;
    if (!special) return;
    const resize = special.resize ??= {};
    const { preDispatch, postDispatch } = resize;
    function before(event) {
        const result = preDispatch?.call(this, event);
        if (this === window && !signal.aborted && result !== false) beginResize();
        return result;
    }
    function after(event) {
        if (this === window && !signal.aborted) finishResize();
        return postDispatch?.call(this, event);
    }
    resize.preDispatch = before;
    resize.postDispatch = after;
    signal.addEventListener('abort', () => {
        if (resize.preDispatch === before) resize.preDispatch = preDispatch;
        if (resize.postDispatch === after) resize.postDispatch = postDispatch;
    }, { once: true });
}

export function refresh() {
    if (settings.movingUiProtectLayout === false) {
        finishResize();
        lifetime?.abort();
        lifetime = null;
        presetSave = false;
        return;
    }
    if (lifetime) return;
    lifetime = new AbortController();
    const { signal } = lifetime;
    detachPreset();
    protectResize(signal);
    document.addEventListener('click', event => {
        if (event.target.closest?.('#movingui-preset-save-button')) presetSave = true;
    }, { capture: true, signal });
}

export function initialize(stContext, stSettings) {
    context = stContext;
    settings = stSettings;
    const { eventSource, eventTypes } = context;
    // Native applyMovingUIPreset assigns the new state after awaiting reset.
    if (eventTypes?.MOVABLE_PANELS_RESET) eventSource?.on(eventTypes.MOVABLE_PANELS_RESET, () => {
        if (lifetime) setTimeout(detachPreset, 0);
    });
    if (eventTypes?.SETTINGS_UPDATED) eventSource?.on(eventTypes.SETTINGS_UPDATED, () => {
        if (!presetSave) return;
        presetSave = false;
        detachPreset();
    });
    refresh();
}
