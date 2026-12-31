import { power_user } from '/scripts/power-user.js';
import {
    persona_description_positions,
    setUserAvatar,
    user_avatar,
} from '/scripts/personas.js';
import { save } from './settings-store.js';

const PERSONA_LIST_SELECTOR = '#user_avatar_block';
const TOOLBAR_BUTTON_ID = 'stplus-persona-combination-toggle';
const COMBINATION_PROMPT_KEY = 'stplus_persona_combination';
const CHECKBOX_CLASS = 'stplus-persona-combine-checkbox';
const PRIMARY_CHECKBOX_CLASS = 'stplus-persona-primary-checkbox';
const CONTROLS_CLASS = 'stplus-persona-combine-controls';
const DECORATED_ATTRIBUTE = 'data-stplus-persona-combine';

let context = null;
let settings = null;
let personaObserver = null;
let refreshScheduled = false;
let applying = false;
let lifecycleEventsBound = false;
const CHAT_KEY = 'stplusPersonas';
const MEMORY_ID = 'stplus-persona-memory';
let loadingChat = false;
let selectionVersion = 0;
let nativeChoice = null;

/**
 * Combine persona descriptions without changing their internal formatting.
 * The newline is intentional: it keeps each persona's text as a separate
 * prompt block while avoiding the literal `/n` typo that would leak into the
 * prompt.
 */
export function combinePersonaDescriptions(ids, descriptions) {
    return ids
        .map((id) => String(descriptions?.[id]?.description ?? '').trim())
        .filter(Boolean)
        .join('\n');
}

export function orderPersonaIds(ids, primaryId) {
    const unique = [...new Set(ids)];
    if (!primaryId || !unique.includes(primaryId)) return unique;
    return [primaryId, ...unique.filter((id) => id !== primaryId)];
}

function isEnabled() {
    return settings?.personaCombinationEnabled !== false;
}

function memoryEnabled() {
    return isEnabled() && settings?.rememberChatPersonas !== false;
}

function currentChat() {
    const live = globalThis.SillyTavern?.getContext?.() ?? context;
    const id = live?.getCurrentChatId?.() ?? live?.chatId;
    const metadata = live?.chatMetadata ?? live?.chat_metadata;
    if (!id || !metadata) return null;
    const key = JSON.stringify([live.groupId, live.characters?.[live.characterId]?.avatar, id, metadata.integrity]);
    return { live, key, metadata };
}

function remembered() {
    const value = memoryEnabled() && currentChat()?.metadata[CHAT_KEY];
    return typeof value?.primary === 'string' && Array.isArray(value.additional) ? value : null;
}

function available(id) {
    return typeof id === 'string' && Object.hasOwn(power_user.personas ?? {}, id);
}

function saveMemory(value) {
    const chat = currentChat();
    if (!chat || !memoryEnabled() || loadingChat) return;
    if (value) {
        chat.metadata[CHAT_KEY] = value;
        // Follow an existing native chat lock without creating one on Forget.
        if (chat.metadata.persona && available(value.primary)) chat.metadata.persona = value.primary;
    } else {
        delete chat.metadata[CHAT_KEY];
    }
    const previous = globalThis.stplusChatSaveQueue ?? Promise.resolve();
    globalThis.stplusChatSaveQueue = previous.catch(() => {}).then(async () => {
        const active = currentChat();
        if (active?.key !== chat.key) return;
        const persist = active.live.saveMetadata ?? active.live.saveChat;
        if (!persist) throw new Error('Chat save unavailable');
        await persist.call(active.live);
    }).catch(error => {
        console.error('[SillyTavernPlus] Persona selection save failed', error);
        globalThis.toastr?.error('Could not save personas for this chat.');
    });
}

function rememberSelection(ids, primary) {
    const previous = remembered();
    const chosen = primary ?? ids[0] ?? user_avatar;
    if (!available(chosen)) {
        globalThis.toastr?.warning('Choose a primary persona first.');
        return;
    }
    const missing = previous?.additional.filter(id => typeof id === 'string' && !available(id)) ?? [];
    const additional = [...new Set([...ids, ...missing])].filter(id => id !== chosen);
    saveMemory({ primary: chosen, additional, ...(ids.length ? {} : { cleared: true }) });
}

function getSelectedIds() {
    const record = remembered();
    if (record) {
        if (record.cleared || !available(record.primary)) return [];
        return [...new Set([record.primary, ...record.additional.filter(available)])];
    }
    const selected = Array.isArray(settings?.personaCombinationSelected)
        ? settings.personaCombinationSelected
        : [];
    return [...new Set(selected.filter(available))];
}

function getPrimaryId(selected = getSelectedIds()) {
    const primary = remembered()?.primary ?? settings?.personaCombinationPrimary;
    if (typeof primary === 'string' && selected.includes(primary)) return primary;
    if (typeof user_avatar === 'string' && selected.includes(user_avatar)) return user_avatar;
    return selected[0] ?? null;
}

function getOrderedSelectedIds() {
    return orderPersonaIds(getSelectedIds(), getPrimaryId());
}

function persistSelection(ids, primary = getPrimaryId(ids)) {
    if (remembered()) {
        rememberSelection(ids, ids.includes(primary) ? primary : ids[0]);
        return;
    }
    settings.personaCombinationSelected = [...ids];
    settings.personaCombinationPrimary = typeof primary === 'string' && ids.includes(primary) ? primary : null;
    save();
}

function clearCombinationPrompt() {
    context?.setExtensionPrompt?.(COMBINATION_PROMPT_KEY, '', 0, 0);
}

/**
 * Leave SillyTavern's native persona state untouched. The native primary
 * persona is injected by SillyTavern exactly as usual; this module only adds
 * the other selected descriptions after it through an extension prompt.
 */
function setCombinationPrompt(ids) {
    const primaryId = ids[0];
    const extras = combinePersonaDescriptions(ids.slice(1), power_user.persona_descriptions);
    const primary = power_user.persona_descriptions?.[primaryId];
    if (!extras || !primary || primary.position === persona_description_positions.NONE) {
        clearCombinationPrompt();
        return;
    }

    if (primary.position === persona_description_positions.AT_DEPTH) {
        context?.setExtensionPrompt?.(
            COMBINATION_PROMPT_KEY,
            extras,
            1,
            primary.depth ?? 2,
            false,
            primary.role ?? 0,
        );
        return;
    }

    // For native in-prompt and author-note placements, SillyTavern's native
    // persona prompt is created first. A regular in-prompt extension is then
    // appended without changing the native persona's position, depth, role,
    // lorebook, editor value, or other native behavior.
    context?.setExtensionPrompt?.(COMBINATION_PROMPT_KEY, extras, 0, 0);
}

async function applySelection(ids = getOrderedSelectedIds()) {
    if (loadingChat) return;
    const version = ++selectionVersion;
    applying = false;
    if (!isEnabled()) {
        clearCombinationPrompt();
        return;
    }
    const record = remembered();
    if (!ids.length && record?.cleared && available(record.primary)) ids = [record.primary];
    if (!ids.length) {
        clearCombinationPrompt();
        return;
    }

    const ordered = orderPersonaIds(ids, getPrimaryId(ids));
    const primaryId = ordered[0];
    applying = true;
    try {
        // Selecting a primary uses the native persona switch, so all native
        // current-persona behavior remains authoritative.
        if (user_avatar !== primaryId) {
            await setUserAvatar(primaryId, { toastPersonaNameChange: false, navigateToCurrent: false });
        }
        if (version === selectionVersion && isEnabled()) setCombinationPrompt(ordered);
    } finally {
        if (version === selectionVersion) applying = false;
    }
}

function getPersonaCards() {
    const list = document.querySelector(PERSONA_LIST_SELECTOR);
    return list instanceof HTMLElement
        ? [...list.querySelectorAll('.avatar-container[data-avatar-id]')]
        : [];
}

async function restoreSelection() {
    const record = remembered();
    if (record && !available(record.primary)) {
        globalThis.toastr?.warning('The saved primary persona is missing. Its reference has been kept.');
    }
    await applySelection();
    decoratePersonaList();
}

function updateMemoryButtons(host) {
    let controls = document.getElementById(MEMORY_ID);
    if (!memoryEnabled() || !host) {
        controls?.remove();
        return;
    }
    if (!controls) {
        controls = document.createElement('span');
        controls.id = MEMORY_ID;
        controls.className = 'flex-container flexNoGap';
        for (const action of ['toggle', 'restore']) {
            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'menu_button fa-solid';
            button.addEventListener('click', async event => {
                event.stopPropagation();
                if (action === 'toggle') {
                    if (remembered()) {
                        saveMemory(null);
                        // Forget only the ST+ association. Keep a native chat lock.
                        const lock = currentChat()?.metadata.persona;
                        if (available(lock)) persistSelection([...new Set([...getSelectedIds(), lock])], lock);
                    }
                    else {
                        const ids = getOrderedSelectedIds();
                        rememberSelection(ids.length ? ids : [user_avatar], getPrimaryId(ids) ?? user_avatar);
                    }
                }
                await restoreSelection();
            });
            controls.append(button);
        }
    }
    const saved = Boolean(remembered());
    const [toggle, restore] = controls.children;
    for (const [button, icon, title, disabled] of [
        [toggle, saved ? 'fa-lock' : 'fa-lock-open', saved ? 'Forget personas for this chat' : 'Remember personas for this chat', !currentChat()],
        [restore, 'fa-rotate-left', 'Restore saved personas for this chat', !saved],
    ]) {
        const classes = 'menu_button fa-solid ' + icon;
        if (button.className !== classes) button.className = classes;
        button.title = title;
        button.setAttribute('aria-label', title);
        button.disabled = disabled || loadingChat;
    }
    if (controls.parentElement !== host) host.append(controls);
}

function updateToolbar() {
    const list = document.querySelector(PERSONA_LIST_SELECTOR);
    if (!(list instanceof HTMLElement) || !isEnabled()) {
        document.getElementById(TOOLBAR_BUTTON_ID)?.remove();
        updateMemoryButtons(null);
        return;
    }

    let button = document.getElementById(TOOLBAR_BUTTON_ID);
    if (!(button instanceof HTMLButtonElement)) {
        button = document.createElement('button');
        button.type = 'button';
        button.id = TOOLBAR_BUTTON_ID;
        button.className = 'menu_button menu_button_icon stplus-persona-combination-toolbar';
        button.addEventListener('click', async (event) => {
            event.preventDefault();
            event.stopPropagation();
            const allIds = Object.keys(power_user.personas ?? {});
            const selected = getSelectedIds();
            const next = allIds.length > 0 && allIds.every((id) => selected.includes(id)) ? [] : allIds;
            persistSelection(next, getPrimaryId(next) ?? next[0] ?? null);
            await applySelection(next);
            decoratePersonaList();
            updateToolbar();
        });
    }

    const allIds = Object.keys(power_user.personas ?? {});
    const selected = getSelectedIds();
    const allSelected = allIds.length > 0 && allIds.every((id) => selected.includes(id));
    button.title = allSelected ? 'Clear all persona selections' : 'Select all personas';
    button.setAttribute('aria-label', button.title);
    const iconClass = allSelected ? 'fa-square-xmark' : 'fa-check-double';
    if (button.dataset.stplusIcon !== iconClass) {
        button.innerHTML = `<i class="fa-solid ${iconClass}" aria-hidden="true"></i>`;
        button.dataset.stplusIcon = iconClass;
    }

    const gridToggle = document.getElementById('persona_grid_toggle');
    const host = gridToggle?.parentElement ?? list.parentElement;
    if (host instanceof HTMLElement && button.parentElement !== host) host.appendChild(button);
    updateMemoryButtons(host);
}

function decoratePersonaList() {
    const selected = new Set(getSelectedIds());
    const primary = getPrimaryId([...selected]);
    for (const card of getPersonaCards()) {
        const avatarId = card.getAttribute('data-avatar-id');
        if (!avatarId) continue;
        let controls = card.querySelector(`.${CONTROLS_CLASS}`);
        if (!(controls instanceof HTMLElement)) {
            const legacyCheckbox = [...card.children].find((element) => element.classList?.contains(CHECKBOX_CLASS));
            controls = document.createElement('div');
            controls.className = CONTROLS_CLASS;
            controls.title = 'Persona combination controls';
            controls.addEventListener('click', (event) => event.stopPropagation());

            const includeLabel = document.createElement('label');
            includeLabel.className = 'stplus-persona-control stplus-persona-include-control';
            includeLabel.title = 'Include this persona in the combined prompt';
            const checkbox = document.createElement('input');
            checkbox.type = 'checkbox';
            checkbox.className = CHECKBOX_CLASS;
            checkbox.dataset.avatarId = avatarId;
            checkbox.addEventListener('change', async (event) => {
                event.stopPropagation();
                const ids = new Set(getSelectedIds());
                if (checkbox.checked) ids.add(avatarId);
                else ids.delete(avatarId);
                const next = [...ids];
                const nextPrimary = getPrimaryId(next) === avatarId && !checkbox.checked ? null : getPrimaryId();
                persistSelection(next, nextPrimary);
                await applySelection(next);
                decoratePersonaList();
                updateToolbar();
            });
            const includeMarker = document.createElement('span');
            includeMarker.className = 'stplus-persona-control-marker';
            includeMarker.textContent = 'C';
            includeMarker.setAttribute('aria-hidden', 'true');
            includeLabel.append(checkbox, includeMarker);

            const primaryLabel = document.createElement('label');
            primaryLabel.className = 'stplus-persona-control stplus-persona-primary-control';
            primaryLabel.title = 'Use this as the primary persona (first in the combined prompt)';
            const primaryCheckbox = document.createElement('input');
            primaryCheckbox.type = 'checkbox';
            primaryCheckbox.className = PRIMARY_CHECKBOX_CLASS;
            primaryCheckbox.dataset.avatarId = avatarId;
            primaryCheckbox.addEventListener('change', async (event) => {
                event.stopPropagation();
                const ids = new Set(getSelectedIds());
                if (primaryCheckbox.checked) ids.add(avatarId);
                const next = [...ids];
                const nextPrimary = primaryCheckbox.checked ? avatarId : null;
                persistSelection(next, nextPrimary);
                await applySelection(next);
                decoratePersonaList();
                updateToolbar();
            });
            const primaryMarker = document.createElement('span');
            primaryMarker.className = 'stplus-persona-control-marker';
            primaryMarker.textContent = 'P';
            primaryMarker.setAttribute('aria-hidden', 'true');
            primaryLabel.append(primaryCheckbox, primaryMarker);

            controls.append(includeLabel, primaryLabel);
            card.appendChild(controls);
            legacyCheckbox?.remove();
        }

        const checkbox = controls.querySelector(`.${CHECKBOX_CLASS}`);
        const primaryCheckbox = controls.querySelector(`.${PRIMARY_CHECKBOX_CLASS}`);
        if (!(checkbox instanceof HTMLInputElement) || !(primaryCheckbox instanceof HTMLInputElement)) continue;
        checkbox.checked = selected.has(avatarId);
        primaryCheckbox.checked = primary === avatarId;
        checkbox.setAttribute('aria-label', `Include ${power_user.personas?.[avatarId] ?? avatarId} in combined persona`);
        primaryCheckbox.setAttribute('aria-label', `Make ${power_user.personas?.[avatarId] ?? avatarId} the primary persona`);
        card.setAttribute(DECORATED_ATTRIBUTE, '1');
        card.classList.toggle('stplus-persona-combine-selected', selected.has(avatarId));
    }
    updateToolbar();
}

function removeDecorations() {
    updateMemoryButtons(null);
    document.querySelectorAll(`.${CONTROLS_CLASS}`).forEach((element) => element.remove());
    document.querySelectorAll(`[${DECORATED_ATTRIBUTE}]`).forEach((element) => {
        element.classList.remove('stplus-persona-combine-selected');
        element.removeAttribute(DECORATED_ATTRIBUTE);
    });
    document.getElementById(TOOLBAR_BUTTON_ID)?.remove();
}

function scheduleRefresh() {
    if (refreshScheduled || !isEnabled() || loadingChat) return;
    refreshScheduled = true;
    const run = () => {
        refreshScheduled = false;
        if (loadingChat) return;
        if (!isEnabled()) {
            removeDecorations();
            if (!applying) clearCombinationPrompt();
            return;
        }
        decoratePersonaList();
        if (!applying) void applySelection();
    };
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(run);
    else window.setTimeout(run, 0);
}

function registerLifecycleEvents() {
    if (lifecycleEventsBound) return;
    const source = context?.eventSource;
    const types = context?.eventTypes ?? context?.event_types;
    if (!source?.on || !types) return;
    if (types.CHAT_CHANGED) {
        // ST resolves character/default/chat locks inside CHAT_CHANGED. The
        // nested PERSONA_CHANGED event is not a manual selection.
        source.makeFirst?.(types.CHAT_CHANGED, () => {
            loadingChat = true;
            nativeChoice = null;
            selectionVersion++;
            applying = false;
            clearCombinationPrompt();
        });
        source.on(types.CHAT_CHANGED, async id => {
            const chat = currentChat();
            if (typeof id === 'string' && id && chat && id !== String(chat.live.getCurrentChatId?.() ?? chat.live.chatId)) {
                loadingChat = false;
                return;
            }
            loadingChat = false;
            if (!isEnabled()) return;
            if (!chat) {
                clearCombinationPrompt();
                updateToolbar();
                return;
            }
            if (!remembered() && available(user_avatar) && (nativeChoice || chat.metadata.persona === user_avatar)) {
                const ids = getSelectedIds();
                if (getPrimaryId(ids) !== user_avatar) persistSelection([...new Set([...ids, user_avatar])], user_avatar);
            }
            nativeChoice = { key: chat.key, id: user_avatar };
            await restoreSelection();
        });
    }
    const onCreated = async () => {
        const chat = currentChat();
        if (!chat || !memoryEnabled() || settings.rememberNewChatPersonas === false || remembered()) return;
        const primary = nativeChoice?.key === chat.key && available(nativeChoice.id) ? nativeChoice.id : user_avatar;
        if (!available(primary)) return;
        const extras = getOrderedSelectedIds().slice(1);
        rememberSelection([primary, ...extras], primary);
        await restoreSelection();
    };
    for (const event of [types.CHAT_CREATED, types.GROUP_CHAT_CREATED]) {
        if (event) source.on(event, onCreated);
    }
    const events = ['PERSONA_CHANGED', 'PERSONA_UPDATED', 'PERSONA_CREATED', 'PERSONA_RENAMED', 'PERSONA_DELETED'];
    for (const name of events) {
        const event = types[name];
        if (event) {
            source.on(event, () => {
                if (!isEnabled()) return;
                if (loadingChat) {
                    if (name === 'PERSONA_CHANGED') nativeChoice = { id: user_avatar };
                    return;
                }
                // A native persona click is authoritative. Keep the selected
                // native persona as primary instead of switching it back to a
                // stale combination setting during the refresh.
                if (name === 'PERSONA_CHANGED' && !applying && user_avatar && power_user.personas?.[user_avatar]) {
                    const selected = new Set(getSelectedIds());
                    selected.add(user_avatar);
                    persistSelection([...selected], user_avatar);
                    setCombinationPrompt(getOrderedSelectedIds());
                }
                scheduleRefresh();
            });
        }
    }
    lifecycleEventsBound = true;
}

export function initialize(stContext, stSettings) {
    context = stContext;
    settings = stSettings;
    registerLifecycleEvents();
    refresh();
}

function observePersonaPanel() {
    if (!personaObserver && document.body) {
        personaObserver = new MutationObserver((mutations) => {
            const personaMutation = mutations.some((mutation) => {
                const target = mutation.target instanceof Element ? mutation.target : null;
                if (target?.closest(`${PERSONA_LIST_SELECTOR}, #persona-management-button`)) return true;
                return [...mutation.addedNodes, ...mutation.removedNodes].some((node) => {
                    if (!(node instanceof Element)) return false;
                    return node.matches(`${PERSONA_LIST_SELECTOR}, #persona-management-button`)
                        || Boolean(node.querySelector(`${PERSONA_LIST_SELECTOR}, #persona-management-button`));
                });
            });
            if (personaMutation) {
                scheduleRefresh();
            }
        });
        personaObserver.observe(document.getElementById('persona-management-button') ?? document.body, {
            attributes: true,
            attributeFilter: ['class', 'style', 'hidden', 'aria-hidden'],
            childList: true,
            subtree: true,
        });
    }
}

export function refresh() {
    if (!settings) return;
    if (!isEnabled()) {
        selectionVersion++;
        applying = false;
        personaObserver?.disconnect();
        personaObserver = null;
        removeDecorations();
        clearCombinationPrompt();
        return;
    }
    observePersonaPanel();
    decoratePersonaList();
    const ids = getOrderedSelectedIds();
    if ((ids.length || remembered()?.cleared) && !applying) void applySelection(ids);
    else if (!ids.length) clearCombinationPrompt();
}
