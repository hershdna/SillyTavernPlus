import { save } from './settings-store.js';

const SETTINGS_BUTTON_ID = 'stplus-module-manager-button';
const LEGACY_SETTINGS_BUTTON_ID = 'stplus-settings-button';
const SETTINGS_WINDOW_ID = 'stplus-settings-window';
const RESIZE_HANDLE_CLASS = 'stplus-settings-resize-handle';
const NATIVE_MOVINGUI_MANAGER_ID = 'stplus-native-movingui-window-manager-button';

let settings = null;
let callbacks = null;

function closeSettingsWindow() {
    document.getElementById(SETTINGS_WINDOW_ID)?.classList.remove('stplus-settings-window-open');
}

function toggleSettingsWindow(event) {
    event?.preventDefault?.();
    event?.stopPropagation?.();
    document.getElementById(SETTINGS_WINDOW_ID)?.classList.toggle('stplus-settings-window-open');
}

function getToolbarHost() {
    const candidates = ['#top-settings-holder', '#top-bar', '#extensionTopBar'];
    return candidates
        .map((selector) => document.querySelector(selector))
        .find((element) => element instanceof HTMLElement) ?? null;
}

function createCheckbox(id, labelText, description, onChange) {
    const row = document.createElement('label');
    row.className = 'stplus-settings-option';
    row.htmlFor = id;

    const input = document.createElement('input');
    input.type = 'checkbox';
    input.id = id;
    // The global UI observer can refresh this settings window while a user is
    // typing. Commit on each input event so a refresh never restores the old
    // value over text that has not yet blurred.
    input.addEventListener('input', () => {
        onChange(input.checked);
        save();
    });

    const copy = document.createElement('span');
    const label = document.createElement('strong');
    label.textContent = labelText;
    const help = document.createElement('small');
    help.textContent = description;
    copy.append(label, help);
    row.append(input, copy);
    return row;
}

function createSettingsSection(titleText) {
    const section = document.createElement('section');
    section.className = 'stplus-settings-section';
    const title = document.createElement('h4');
    title.className = 'stplus-settings-section-title';
    title.textContent = titleText;
    section.appendChild(title);
    return section;
}

function installNativeMovingUiManagerButton() {
    const movingUiReset = document.getElementById('movingUIreset');
    if (!(movingUiReset instanceof HTMLElement) || !(movingUiReset.parentElement instanceof HTMLElement)) return;

    let button = document.getElementById(NATIVE_MOVINGUI_MANAGER_ID);
    if (!(button instanceof HTMLElement)) {
        button = document.createElement('div');
        button.id = NATIVE_MOVINGUI_MANAGER_ID;
        button.className = 'menu_button margin0';
        button.title = 'Manage open MovingUI windows';
        button.setAttribute('role', 'button');
        button.setAttribute('tabindex', '0');
        button.innerHTML = '<i class="fa-solid fa-window-restore margin-r5" aria-hidden="true"></i><span>Manage open MovingUI windows</span>';
        const openManager = (event) => {
            event.preventDefault();
            event.stopPropagation();
            callbacks?.onMovingUiWindowManager?.();
        };
        button.addEventListener('click', openManager);
        button.addEventListener('keydown', (event) => {
            if (event.key !== 'Enter' && event.key !== ' ') return;
            openManager(event);
        });
    }
    if (button.parentElement !== movingUiReset.parentElement) {
        movingUiReset.after(button);
    }
}

function addResizeHandles(panel) {
    const corners = [
        ['nw', 'top left'],
        ['ne', 'top right'],
        ['sw', 'bottom left'],
        ['se', 'bottom right'],
    ];
    let resizeState = null;
    const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
    const matchesPointer = (event) => {
        if (!resizeState) return false;
        if (resizeState.pointerId === null) return event.pointerId === undefined;
        return event.pointerId === resizeState.pointerId;
    };
    const stopResizing = (event) => {
        if (!matchesPointer(event)) return;
        const handle = resizeState.handle;
        resizeState = null;
        if (event.pointerId !== undefined && handle.hasPointerCapture?.(event.pointerId)) handle.releasePointerCapture(event.pointerId);
    };
    const resize = (event) => {
        if (!matchesPointer(event)) return;
        const { corner, startLeft, startTop, startWidth, startHeight, minWidth, minHeight } = resizeState;
        const deltaX = event.clientX - resizeState.startX;
        const deltaY = event.clientY - resizeState.startY;
        const right = startLeft + startWidth;
        const bottom = startTop + startHeight;
        let left = startLeft;
        let top = startTop;
        let width = startWidth;
        let height = startHeight;

        if (corner.includes('e')) width = Math.max(minWidth, Math.min(startWidth + deltaX, window.innerWidth - startLeft - 8));
        else if (corner.includes('w')) {
            left = clamp(startLeft + deltaX, 8, right - minWidth);
            width = right - left;
        }
        if (corner.includes('s')) height = Math.max(minHeight, Math.min(startHeight + deltaY, window.innerHeight - startTop - 8));
        else if (corner.includes('n')) {
            top = clamp(startTop + deltaY, 8, bottom - minHeight);
            height = bottom - top;
        }

        panel.style.left = `${Math.round(left)}px`;
        panel.style.top = `${Math.round(top)}px`;
        panel.style.width = `${Math.round(width)}px`;
        panel.style.height = `${Math.round(height)}px`;
    };
    corners.forEach(([corner, label]) => {
        const handle = document.createElement('div');
        handle.className = `${RESIZE_HANDLE_CLASS} stplus-settings-resize-${corner}`;
        handle.dataset.stplusOwned = '1';
        handle.setAttribute('aria-hidden', 'true');
        handle.title = `Resize SillyTavernPlus settings from the ${label} corner`;
        const startResizing = (event) => {
            if (event.button !== undefined && event.button !== 0) return;
            if (resizeState) {
                event.preventDefault();
                event.stopPropagation();
                event.stopImmediatePropagation?.();
                return;
            }
            const rect = panel.getBoundingClientRect();
            const styles = getComputedStyle(panel);
            panel.style.transform = 'none';
            panel.style.left = `${Math.round(rect.left)}px`;
            panel.style.top = `${Math.round(rect.top)}px`;
            resizeState = {
                corner,
                handle,
                pointerId: event.pointerId ?? null,
                startX: event.clientX,
                startY: event.clientY,
                startLeft: rect.left,
                startTop: rect.top,
                startWidth: rect.width,
                startHeight: rect.height,
                minWidth: Number.parseFloat(styles.minWidth) || 280,
                minHeight: Number.parseFloat(styles.minHeight) || 160,
            };
            if (event.pointerId !== undefined) handle.setPointerCapture?.(event.pointerId);
            event.preventDefault();
            event.stopPropagation();
            event.stopImmediatePropagation?.();
        };
        handle.addEventListener('pointerdown', startResizing);
        handle.addEventListener('mousedown', startResizing);
        handle.addEventListener('pointermove', resize);
        handle.addEventListener('pointerup', stopResizing);
        handle.addEventListener('pointercancel', stopResizing);
        handle.addEventListener('lostpointercapture', stopResizing);
        panel.appendChild(handle);
    });
    const resizeWithMouse = (event) => {
        if (resizeState?.pointerId === null) resize(event);
    };
    const stopMouseResize = (event) => {
        if (resizeState?.pointerId === null) stopResizing(event);
    };
    const resizeWithPointer = (event) => {
        if (resizeState?.pointerId !== null && resizeState?.pointerId !== undefined) resize(event);
    };
    const stopPointerResize = (event) => {
        if (resizeState?.pointerId !== null && resizeState?.pointerId !== undefined) stopResizing(event);
    };
    document.addEventListener('mousemove', resizeWithMouse);
    document.addEventListener('mouseup', stopMouseResize);
    document.addEventListener('pointermove', resizeWithPointer);
    document.addEventListener('pointerup', stopPointerResize);
    document.addEventListener('pointercancel', stopPointerResize);
}

function createSettingsWindow() {
    const panel = document.createElement('section');
    panel.id = SETTINGS_WINDOW_ID;
    panel.className = 'stplus-settings-window';
    panel.setAttribute('aria-label', 'SillyTavernPlus settings');

    const header = document.createElement('div');
    header.className = 'stplus-settings-window-header';
    const title = document.createElement('h3');
    title.textContent = 'SillyTavernPlus Settings';
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'menu_button stplus-settings-window-close';
    close.title = 'Close SillyTavernPlus settings';
    close.setAttribute('aria-label', close.title);
    close.innerHTML = '<i class="fa-solid fa-xmark"></i>';
    close.addEventListener('click', closeSettingsWindow);
    header.append(title, close);

    const body = document.createElement('div');
    body.className = 'stplus-settings-window-body';
    const intro = document.createElement('p');
    intro.textContent = 'Choose which SillyTavernPlus features are active.';
    body.append(intro);
    const worldInfoSection = createSettingsSection('World Info / Lorebooks');
    worldInfoSection.append(createCheckbox(
        'stplus-lorebook-mods-enabled',
        'Lorebook mods',
        'Floating Worlds/Lorebooks window and reasoning-based World Info scanning.',
        (enabled) => {
            settings.lorebookModsEnabled = enabled;
            callbacks?.onLorebookModsChanged?.();
        },
    ));
    worldInfoSection.append(createCheckbox(
        'stplus-chat-lorebooks-enabled',
        'Chat Lorebooks',
        'Select multiple lorebooks for an individual chat without changing global or character lorebooks.',
        (enabled) => {
            settings.chatLorebooksEnabled = enabled;
            callbacks?.onChatLorebooksChanged?.();
        },
    ));
    body.append(worldInfoSection);

    const charactersSection = createSettingsSection('Characters');
    charactersSection.append(createCheckbox(
        'stplus-greeting-mods-enabled',
        'Greeting mods',
        'Alternate greeting reorder controls.',
        (enabled) => {
            settings.greetingModsEnabled = enabled;
            callbacks?.onGreetingModsChanged?.();
        },
    ));
    charactersSection.append(createCheckbox(
        'stplus-greeting-tags-enabled',
        'Greeting tags',
        'Tag greetings and show their tags in chat, Swipe Selection, and Chat Tree. Press Enter to add a tag.',
        (enabled) => {
            settings.greetingTagsEnabled = enabled;
            callbacks?.onGreetingTagsChanged?.();
        },
    ));
    charactersSection.append(createCheckbox(
        'stplus-persona-combination-enabled',
        'Persona combination',
        'Choose a primary persona and include additional persona descriptions with the checkboxes.',
        (enabled) => {
            settings.personaCombinationEnabled = enabled;
            callbacks?.onPersonaCombinationChanged?.();
        },
    ));
    charactersSection.append(createCheckbox(
        'stplus-remember-chat-personas',
        'Remember personas per chat',
        'Restore saved selections when a chat opens. Use the lock in Persona Management to remember or forget a chat.',
        (enabled) => {
            settings.rememberChatPersonas = enabled;
            callbacks?.onPersonaCombinationChanged?.();
            refresh();
        },
    ));
    charactersSection.append(createCheckbox(
        'stplus-remember-new-chat-personas',
        'Automatically remember new chats',
        'Remember the native primary persona and selected extras for newly created chats.',
        (enabled) => { settings.rememberNewChatPersonas = enabled; },
    ));
    charactersSection.append(createCheckbox(
        'stplus-character-description-tag-filter-enabled',
        'Character description tags',
        'Filter per-card Tag: sections from the outgoing character description using [Tag] markers in the latest message. Configure tags in Character Management.',
        (enabled) => {
            settings.characterDescriptionTagFilterEnabled = enabled;
            callbacks?.onCharacterDescriptionTagsChanged?.();
        },
    ));
    charactersSection.append(createCheckbox(
        'stplus-character-instructions-enabled',
        'Character Instructions',
        'Add per-card instructions. In Chat Completion, their final-prompt toggle and order are controlled in the preset Prompt Manager.',
        (enabled) => {
            settings.characterInstructionsEnabled = enabled;
            callbacks?.onCharacterInstructionsChanged?.();
        },
    ));
    body.append(charactersSection);

    const gallerySection = createSettingsSection('Gallery');
    gallerySection.append(createCheckbox(
        'stplus-gallery-enabled',
        'Enhanced gallery',
        'Slideshow, media navigation, favorites, custom ordering, and gallery organization tools.',
        (enabled) => {
            settings.galleryEnabled = enabled;
            callbacks?.onGalleryChanged?.();
        },
    ));
    gallerySection.append(createCheckbox(
        'stplus-comfy-enabled', 'ComfyUI workflows and LoRAs',
        'Import workflows and manage LoRAs in Image Generation.',
        enabled => {
            settings.comfyLorasEnabled = enabled;
            callbacks?.onComfyChanged?.();
        },
    ));
    body.append(gallerySection);

    const chatSection = createSettingsSection('Chat');
    chatSection.append(createCheckbox(
        'stplus-chat-history-enabled',
        'Chat Events',
        'Generate branch-aware event summaries. In Chat Completion, control their final-prompt toggle and order in the preset Prompt Manager.',
        (enabled) => {
            settings.chatHistoryEnabled = enabled;
            callbacks?.onChatHistoryChanged?.();
        },
    ));
    chatSection.append(createCheckbox(
        'stplus-branching-chats-enabled',
        'Chat branching',
        'Keep alternate chat paths in one conversation with a navigable tree and vanilla JSONL export.',
        (enabled) => {
            settings.branchingChatsEnabled = enabled;
            callbacks?.onBranchingChatsChanged?.();
        },
    ));
    body.append(chatSection);

    chatSection.append(createCheckbox(
        'stplus-formatted-message-edit-enabled',
        'Formatted message editing',
        'Choose Formatted or Vanilla mode beside the native edit control. Double-click always opens Vanilla editing.',
        (enabled) => {
            settings.formattedMessageEditEnabled = enabled;
            callbacks?.onFormattedMessageEditChanged?.();
        },
    ));

    const movingUiSection = createSettingsSection('MovingUI');
    movingUiSection.append(createCheckbox(
        'stplus-movingui-protect-layout',
        'Protect MovingUI layout',
        'Keep browser resizing and zoom from saving temporary window positions and sizes. Manual moves, resizing and preset saves still work.',
        (enabled) => {
            settings.movingUiProtectLayout = enabled;
            callbacks?.onMovingUiProtectionChanged?.();
        },
    ));
    movingUiSection.append(createCheckbox(
        'stplus-movingui-resize-enabled',
        'MovingUI corner resizing',
        'Add four-corner resize handles to SillyTavern and third-party MovingUI windows.',
        (enabled) => {
            settings.movingUiResizeEnabled = enabled;
            callbacks?.onMovingUiResizeChanged?.();
        },
    ));
    movingUiSection.append(createCheckbox(
        'stplus-movingui-drag-enabled',
        'MovingUI reposition handles',
        'Show a top-right drag handle on SillyTavernPlus floating windows.',
        (enabled) => {
            settings.movingUiDragEnabled = enabled;
            callbacks?.onMovingUiDragChanged?.();
        },
    ));
    movingUiSection.append(createCheckbox(
        'stplus-movingui-bring-to-front-enabled',
        'Bring MovingUI windows to front',
        'Raise the clicked SillyTavern or third-party MovingUI window above the other floating windows.',
        (enabled) => {
            settings.movingUiBringToFrontEnabled = enabled;
            callbacks?.onMovingUiBringToFrontChanged?.();
        },
    ));
    movingUiSection.append(createCheckbox(
        'stplus-movingui-open-on-top-enabled',
        'Open new MovingUI windows on top',
        'Raise newly-created SillyTavern or third-party MovingUI windows above other floating windows.',
        (enabled) => {
            settings.movingUiOpenOnTopEnabled = enabled;
            callbacks?.onMovingUiOpenOnTopChanged?.();
        },
    ));
    movingUiSection.append(createCheckbox(
        'stplus-movingui-unbounded-resize-enabled',
        'Remove MovingUI resize limits',
        'Allow MovingUI windows to grow beyond the viewport; oversized windows may need to be dragged back into view.',
        (enabled) => {
            settings.movingUiUnboundedResizeEnabled = enabled;
            callbacks?.onMovingUiUnboundedResizeChanged?.();
        },
    ));
    body.append(movingUiSection);

    panel.append(header, body);
    document.body.appendChild(panel);
    addResizeHandles(panel);
    return panel;
}

function installSettingsButton() {
    const host = getToolbarHost();
    if (!(host instanceof HTMLElement)) return;
    document.querySelector(`#${LEGACY_SETTINGS_BUTTON_ID}[data-stplus-owned="1"]`)?.remove();
    let button = document.getElementById(SETTINGS_BUTTON_ID);
    if (!(button instanceof HTMLButtonElement)) {
        button = document.createElement('button');
        button.type = 'button';
        button.id = SETTINGS_BUTTON_ID;
        button.dataset.stplusOwned = '1';
        button.title = 'Open SillyTavernPlus settings';
        button.setAttribute('aria-label', button.title);
        const icon = document.createElement('i');
        icon.className = 'fa-solid fa-puzzle-piece fa-fw stplus-settings-icon';
        icon.setAttribute('aria-hidden', 'true');
        button.appendChild(icon);
        button.addEventListener('click', toggleSettingsWindow);
        button.addEventListener('keydown', (event) => {
            if (event.key !== 'Enter' && event.key !== ' ') return;
            toggleSettingsWindow(event);
        });
    }
    button.className = 'stplus-module-manager-button';
    if (button.parentElement !== host) host.appendChild(button);
}

export function initialize(stSettings, stCallbacks) {
    settings = stSettings;
    callbacks = stCallbacks;
    if (!document.getElementById(SETTINGS_WINDOW_ID)) createSettingsWindow();
}

export function refresh() {
    installSettingsButton();
    installNativeMovingUiManagerButton();
    const lorebookCheckbox = document.getElementById('stplus-lorebook-mods-enabled');
    const greetingCheckbox = document.getElementById('stplus-greeting-mods-enabled');
    const greetingTagsCheckbox = document.getElementById('stplus-greeting-tags-enabled');
    const galleryCheckbox = document.getElementById('stplus-gallery-enabled');
    const personaCombinationCheckbox = document.getElementById('stplus-persona-combination-enabled');
    const characterDescriptionTagFilterCheckbox = document.getElementById('stplus-character-description-tag-filter-enabled');
    const branchingChatsCheckbox = document.getElementById('stplus-branching-chats-enabled');
    const chatHistoryCheckbox = document.getElementById('stplus-chat-history-enabled');
    const formattedMessageEditCheckbox = document.getElementById('stplus-formatted-message-edit-enabled');
    const movingUiResizeCheckbox = document.getElementById('stplus-movingui-resize-enabled');
    const protection = document.getElementById('stplus-movingui-protect-layout');
    if (protection) protection.checked = settings.movingUiProtectLayout !== false;
    const movingUiDragCheckbox = document.getElementById('stplus-movingui-drag-enabled');
    const movingUiBringToFrontCheckbox = document.getElementById('stplus-movingui-bring-to-front-enabled');
    const movingUiOpenOnTopCheckbox = document.getElementById('stplus-movingui-open-on-top-enabled');
    const movingUiUnboundedResizeCheckbox = document.getElementById('stplus-movingui-unbounded-resize-enabled');
    if (lorebookCheckbox) lorebookCheckbox.checked = settings.lorebookModsEnabled;
    const comfyCheckbox = document.getElementById('stplus-comfy-enabled');
    if (comfyCheckbox) comfyCheckbox.checked = settings.comfyLorasEnabled;
    const chatLorebooksCheckbox = document.getElementById('stplus-chat-lorebooks-enabled');
    if (chatLorebooksCheckbox) chatLorebooksCheckbox.checked = settings.chatLorebooksEnabled;
    if (greetingCheckbox) greetingCheckbox.checked = settings.greetingModsEnabled;
    if (greetingTagsCheckbox) greetingTagsCheckbox.checked = settings.greetingTagsEnabled;
    if (galleryCheckbox) galleryCheckbox.checked = settings.galleryEnabled;
    if (personaCombinationCheckbox) personaCombinationCheckbox.checked = settings.personaCombinationEnabled;
    const remember = document.getElementById('stplus-remember-chat-personas');
    const rememberNew = document.getElementById('stplus-remember-new-chat-personas');
    if (remember) remember.checked = settings.rememberChatPersonas !== false;
    if (rememberNew) {
        rememberNew.checked = settings.rememberNewChatPersonas !== false;
        rememberNew.disabled = settings.rememberChatPersonas === false;
    }
    if (characterDescriptionTagFilterCheckbox) characterDescriptionTagFilterCheckbox.checked = settings.characterDescriptionTagFilterEnabled;
    if (branchingChatsCheckbox) branchingChatsCheckbox.checked = settings.branchingChatsEnabled;
    if (chatHistoryCheckbox) chatHistoryCheckbox.checked = settings.chatHistoryEnabled;
    if (formattedMessageEditCheckbox) formattedMessageEditCheckbox.checked = settings.formattedMessageEditEnabled;
    if (movingUiResizeCheckbox) movingUiResizeCheckbox.checked = settings.movingUiResizeEnabled;
    if (movingUiDragCheckbox) movingUiDragCheckbox.checked = settings.movingUiDragEnabled;
    if (movingUiBringToFrontCheckbox) movingUiBringToFrontCheckbox.checked = settings.movingUiBringToFrontEnabled;
    if (movingUiOpenOnTopCheckbox) movingUiOpenOnTopCheckbox.checked = settings.movingUiOpenOnTopEnabled;
    if (movingUiUnboundedResizeCheckbox) movingUiUnboundedResizeCheckbox.checked = settings.movingUiUnboundedResizeEnabled;
}
