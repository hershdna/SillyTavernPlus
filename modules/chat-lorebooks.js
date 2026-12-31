import { loadWorldInfo, world_names } from '/scripts/world-info.js';

const METADATA_KEY = 'stplusChatLorebooks';
const CONTROL_ID = 'stplus-chat-lorebooks';

let context = null;
let settings = null;
let eventsBound = false;

function isEnabled() { return settings?.chatLorebooksEnabled !== false; }
function getLiveContext() { return window.SillyTavern?.getContext?.() ?? context; }
function getMetadata() {
    const live = getLiveContext();
    return live?.chatMetadata ?? live?.chat_metadata ?? null;
}
function normalizeBooks(value) {
    const available = Array.isArray(world_names) ? new Set(world_names) : null;
    return [...new Set((Array.isArray(value) ? value : [])
        .filter((name) => typeof name === 'string' && name.trim())
        .map((name) => name.trim())
        .filter((name) => !available || available.has(name)))];
}
function selectedBooks() { return normalizeBooks(getMetadata()?.[METADATA_KEY]); }
function saveChat() {
    const live = getLiveContext();
    if (typeof live?.saveChatDebounced === 'function') return live.saveChatDebounced();
    if (typeof live?.saveChat === 'function') return void live.saveChat();
    if (typeof live?.saveMetadata === 'function') return void live.saveMetadata();
}
function setSelectedBooks(books) {
    const metadata = getMetadata();
    if (!metadata || typeof metadata !== 'object') return;
    const next = normalizeBooks(books);
    if (next.length) metadata[METADATA_KEY] = next;
    else delete metadata[METADATA_KEY];
    saveChat();
    refreshControl();
}

function createControl() {
    const panel = document.createElement('section');
    panel.id = CONTROL_ID;
    panel.className = 'stplus-chat-lorebooks flex-container flexFlowColumn';
    const heading = document.createElement('strong');
    heading.textContent = 'Chat Lorebooks';
    const help = document.createElement('small');
    help.textContent = 'Applied only to this chat. Character, global, persona, and native chat lorebooks continue to work normally.';
    const select = document.createElement('select');
    select.className = 'text_pole stplus-chat-lorebooks-select';
    select.multiple = true;
    select.size = 5;
    select.title = 'Select lorebooks to add only to the current chat';
    select.addEventListener('change', () => setSelectedBooks([...select.selectedOptions].map((option) => option.value)));
    const footer = document.createElement('div');
    footer.className = 'stplus-chat-lorebooks-footer';
    const status = document.createElement('small');
    status.className = 'stplus-chat-lorebooks-status';
    const clear = document.createElement('button');
    clear.type = 'button'; clear.className = 'menu_button'; clear.textContent = 'Clear';
    clear.addEventListener('click', () => setSelectedBooks([]));
    footer.append(status, clear);
    panel.append(heading, help, select, footer);
    return panel;
}
function mountControl() {
    const nativeSelect = document.getElementById('world_info');
    if (!(nativeSelect instanceof HTMLElement)) return null;
    let panel = document.getElementById(CONTROL_ID);
    if (!(panel instanceof HTMLElement)) {
        panel = createControl();
        nativeSelect.parentElement?.after(panel);
    }
    return panel;
}
function refreshControl() {
    const panel = mountControl();
    if (!(panel instanceof HTMLElement)) return;
    if (panel.hidden !== !isEnabled()) panel.hidden = !isEnabled();
    if (panel.hidden) return;
    const select = panel.querySelector('.stplus-chat-lorebooks-select');
    const status = panel.querySelector('.stplus-chat-lorebooks-status');
    if (!(select instanceof HTMLSelectElement) || !(status instanceof HTMLElement)) return;
    const selected = selectedBooks();
    const names = Array.isArray(world_names) ? world_names : [];
    if (document.activeElement !== select) {
        const active = new Set(selected);
        if (select.options.length !== names.length || names.some((name, i) => select.options[i].value !== name)) {
            select.replaceChildren(...names.map(name => new Option(name, name, false, active.has(name))));
        } else {
            for (const option of select.options) {
                const checked = active.has(option.value);
                if (option.selected !== checked) option.selected = checked;
            }
        }
    }
    const label = selected.length ? `${selected.length} selected for this chat` : 'No chat-only lorebooks selected';
    if (status.textContent !== label) status.textContent = label;
}

async function appendSelectedChatLore({ globalLore = [], characterLore = [], chatLore = [], personaLore = [] } = {}) {
    if (!isEnabled()) return;
    const selected = selectedBooks();
    if (!selected.length) return;
    const present = new Set([...globalLore, ...characterLore, ...chatLore, ...personaLore].map((entry) => entry?.world).filter(Boolean));
    for (const name of selected) {
        if (present.has(name)) continue;
        const data = await loadWorldInfo(name);
        const entries = data?.entries && typeof data.entries === 'object'
            ? Object.entries(data.entries).map(([uid, entry]) => ({ uid, world: name, ...entry }))
            : [];
        chatLore.push(...entries);
        present.add(name);
    }
}

function bindEvents() {
    if (eventsBound) return;
    const live = getLiveContext();
    const source = live?.eventSource ?? context?.eventSource;
    const types = live?.eventTypes ?? live?.event_types ?? context?.eventTypes ?? context?.event_types;
    if (!source?.on || !types) return;
    if (types.WORLDINFO_ENTRIES_LOADED) source.on(types.WORLDINFO_ENTRIES_LOADED, appendSelectedChatLore);
    for (const name of ['APP_READY', 'CHAT_CHANGED', 'CHAT_CREATED', 'CHAT_LOADED', 'WORLDINFO_UPDATED', 'WORLDINFO_SETTINGS_UPDATED']) {
        if (types[name]) source.on(types[name], refreshControl);
    }
    eventsBound = true;
}

export function initialize(stContext, stSettings) {
    context = stContext;
    settings = stSettings;
    bindEvents();
    refresh();
}
export function refresh() { refreshControl(); }
export { appendSelectedChatLore, normalizeBooks };
