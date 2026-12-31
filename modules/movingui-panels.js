// One registry for every MovingUI subsystem.  Keep each capability explicit:
// not every floating panel can safely receive ST+ drag/resize handles, but all
// of them can be listed and fronted.  This prevents selector drift where a
// newly-supported window works in only one MovingUI feature.
const NATIVE_PANEL_SELECTORS = [
    '#sheld',
    '#left-nav-panel',
    '#right-nav-panel',
    '#WorldInfo',
    '#floatingPrompt',
    '#completion_prompt_manager_popup',
    '#logprobsViewer',
    '#cfgConfig',
    '#expression-holder',
    '#groupMemberListPopout',
    '#summaryExtensionPopout',
    '#gallery',
    '#movingDivs > div',
];

const STPLUS_PANEL_SELECTORS = [
    '.stplus-settings-window',
    '.stplus-branching-window',
    '.stplus-chat-history-window',
    '.galleryImageDraggable',
];

const GENERIC_FLOATING_PANEL_SELECTORS = [
    '#top-settings-holder .drawer-content',
    '#top-bar .drawer-content',
    '#options',
    '#extensionsMenu',
    '#character_popup',
    '#select_chat_popup',
    '#rawPromptPopup',
    '.popup .popper-modal',
    '.ui-dialog',
    '.ui-autocomplete',
    '[role="dialog"]',
    '.popup',
    '[data-dragged]',
];

// Document fallbacks are only needed between pointer down and release.
export function trackGesture(event, move, stop) {
    const controller = new AbortController();
    const options = { signal: controller.signal };
    const mouse = event.pointerId === undefined;
    document.addEventListener(mouse ? 'mousemove' : 'pointermove', move, options);
    document.addEventListener(mouse ? 'mouseup' : 'pointerup', stop, options);
    if (!mouse) document.addEventListener('pointercancel', stop, options);
    return controller;
}

function selectors(...groups) {
    return [...new Set(groups.flat())].join(',');
}

// Panels to which ST+ adds its own drag handle. Native panels preserve their
// native MovingUI grip, but still participate in saved-state restoration.
export const MOVINGUI_DRAG_PANEL_SELECTOR = selectors(STPLUS_PANEL_SELECTORS);
export const MOVINGUI_SAVED_STATE_PANEL_SELECTOR = selectors(
    NATIVE_PANEL_SELECTORS,
    STPLUS_PANEL_SELECTORS,
    ['[data-dragged]'],
);

// Windows that receive ST+'s corner resize handles. World Info and ST+
// settings windows intentionally keep their own layout/controls.
export const MOVINGUI_RESIZE_PANEL_SELECTOR = selectors(
    NATIVE_PANEL_SELECTORS,
    ['.stplus-branching-window', '.stplus-chat-history-window', '[data-dragged]'],
);
export const MOVINGUI_RESIZE_EXCLUDED_SELECTOR = '#WorldInfo, .stplus-settings-window';

// Fronting and the manager need the broadest set: they operate on existing
// floating UI but do not inject resize/drag affordances into it.
export const MOVINGUI_FLOATING_PANEL_SELECTOR = selectors(
    NATIVE_PANEL_SELECTORS,
    STPLUS_PANEL_SELECTORS,
    GENERIC_FLOATING_PANEL_SELECTORS,
);
