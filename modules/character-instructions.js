import { writeExtensionField } from '/scripts/extensions.js';
import { promptManager } from '/scripts/openai.js';

const CARD_FIELD = 'stplus_character_instructions';
const CONTROL_ID = 'stplus-character-instructions-card';
const PROMPT_ID = 'stplusCharacterInstructions';
const TEXT_COMPLETION_KEY = 'stplus_character_instructions';

let context = null;
let settings = null;
let listenersBound = false;
let writeInFlight = null;
let pendingWrite = null;

function isEnabled() { return settings?.characterInstructionsEnabled !== false; }
function getLiveContext() { return window.SillyTavern?.getContext?.() ?? context; }
function getCurrentCharacter() {
    const live = getLiveContext();
    const id = Number(live?.characterId);
    return Number.isInteger(id) ? live?.characters?.[id] ?? null : null;
}
function getCurrentCharacterId() {
    const id = Number(getLiveContext()?.characterId);
    return Number.isInteger(id) ? id : null;
}
function getInstructions(character = getCurrentCharacter()) {
    return typeof character?.data?.extensions?.[CARD_FIELD] === 'string' ? character.data.extensions[CARD_FIELD] : '';
}
function queueCardWrite(characterId, value) {
    pendingWrite = { characterId, value: String(value ?? '') };
    if (writeInFlight) return;
    writeInFlight = (async () => {
        while (pendingWrite) {
            const next = pendingWrite;
            pendingWrite = null;
            await writeExtensionField(next.characterId, CARD_FIELD, next.value);
        }
    })().catch((error) => console.error('[SillyTavernPlus] Failed to save character instructions', error)).finally(() => {
        writeInFlight = null;
        if (pendingWrite) queueCardWrite(pendingWrite.characterId, pendingWrite.value);
    });
}
function updateInstructions(value) {
    const character = getCurrentCharacter();
    const characterId = getCurrentCharacterId();
    if (!character || characterId === null) return;
    character.data ??= {};
    character.data.extensions ??= {};
    character.data.extensions[CARD_FIELD] = String(value ?? '');
    queueCardWrite(characterId, value);
    syncPrompt();
}
function getPromptManager() { return promptManager?.serviceSettings ? promptManager : null; }
function usesPromptManager() { return Boolean(getPromptManager()?.activeCharacter); }
function installSaveGuard(manager) {
    if (manager.__stplusCharacterInstructionsSaveGuard || typeof manager.saveServiceSettings !== 'function') return;
    const saveServiceSettings = manager.saveServiceSettings.bind(manager);
    manager.saveServiceSettings = async (...args) => {
        const prompt = manager.getPromptById?.(PROMPT_ID);
        // Prompt placement belongs to the preset; text belongs only to its card.
        // Never use an extension-only flag as the ownership check here. Native
        // preset normalization intentionally drops unknown fields, which used
        // to leave a blank persisted prompt behind after a preset update.
        if (prompt?.identifier === PROMPT_ID) prompt.content = '';
        try { return await saveServiceSettings(...args); }
        // A SETTINGS_UPDATED refresh can run while the native save is pending.
        // Restoring a captured value here would overwrite that fresh card
        // value (often with the deliberately blank serialized body).
        finally { if (prompt?.identifier === PROMPT_ID) prompt.content = isEnabled() ? getInstructions() : ''; }
    };
    manager.__stplusCharacterInstructionsSaveGuard = true;
}

function installReadOnlyPromptGuard(manager) {
    if (manager.__stplusCharacterInstructionsReadOnlyGuard || typeof manager.isPromptEditAllowed !== 'function') return;
    const isPromptEditAllowed = manager.isPromptEditAllowed.bind(manager);
    manager.isPromptEditAllowed = (prompt) => prompt?.identifier === PROMPT_ID
        ? false
        : isPromptEditAllowed(prompt);
    manager.__stplusCharacterInstructionsReadOnlyGuard = true;
}

function installPromptContentResolver(manager) {
    if (manager.__stplusCharacterInstructionsContentResolver || typeof manager.getPromptCollection !== 'function') return;
    const getPromptCollection = manager.getPromptCollection.bind(manager);
    // Prompt Manager reads its service prompt objects synchronously when it
    // builds the request. A lifecycle refresh can happen too late, so resolve
    // the current card at that collection boundary as well as during UI sync.
    manager.getPromptCollection = (...args) => {
        const prompt = manager.getPromptById?.(PROMPT_ID);
        // The native prompt sanitizer may recreate this object when a preset
        // changes, dropping extension-only properties. Its identifier is the
        // durable contract, so never let a missing marker prevent injection.
        if (prompt) {
            prompt.stplusCardBackedInstructions = true;
            prompt.content = isEnabled() ? getInstructions() : '';
        }
        return getPromptCollection(...args);
    };
    // getPromptCollection is not the only native path that materializes a
    // prompt: dry-runs and prompt rendering both call preparePrompt directly.
    // Resolve there too, so the card value reaches every Prompt Manager path.
    if (typeof manager.preparePrompt === 'function') {
        const preparePrompt = manager.preparePrompt.bind(manager);
        manager.preparePrompt = (prompt, ...args) => {
            if (prompt?.identifier !== PROMPT_ID) return preparePrompt(prompt, ...args);
            const cardBackedPrompt = { ...prompt, stplusCardBackedInstructions: true, content: isEnabled() ? getInstructions() : '' };
            return preparePrompt(cardBackedPrompt, ...args);
        };
    }
    manager.__stplusCharacterInstructionsContentResolver = true;
}
export function syncPrompt() {
    const manager = getPromptManager();
    if (!manager?.activeCharacter) return false;
    installSaveGuard(manager);
    installReadOnlyPromptGuard(manager);
    installPromptContentResolver(manager);
    let prompt = manager.getPromptById?.(PROMPT_ID);
    let created = false;
    if (!prompt) {
        // Custom Prompt Manager entries must not be marked as native system
        // prompts. Native assembly only adds the built-in system identifiers;
        // custom rows are included through the user-prompt path and can still
        // use the `system` role.
        manager.addPrompt({ name: 'Character Instructions', system_prompt: false, role: 'system', content: '', marker: false, stplusCardBackedInstructions: true }, PROMPT_ID);
        prompt = manager.getPromptById?.(PROMPT_ID);
        manager.appendPrompt?.(prompt, manager.activeCharacter);
        const entry = manager.getPromptOrderForCharacter?.(manager.activeCharacter)?.find((item) => item?.identifier === PROMPT_ID);
        if (entry) entry.enabled = true;
        created = true;
    }
    if (!prompt) return false;
    const content = isEnabled() ? getInstructions() : '';
    const contentChanged = prompt.content !== content;
    Object.assign(prompt, { stplusCardBackedInstructions: true, name: 'Character Instructions', system_prompt: false, role: 'system', content });
    // Some Prompt Manager configurations retain an object copy rather than
    // the reference returned by getPromptById. Update through its public API
    // as well, so card text cannot remain in a stale copy.
    manager.updatePromptByIdentifier?.(PROMPT_ID, prompt);
    // A normal Prompt Manager render is a native dry-run: it builds the final
    // prompt locally, updates the token count, and makes the read-only
    // inspector show the current card's value. Only schedule it when the card
    // text actually changed, so DOM refreshes cannot cause a render loop.
    if (contentChanged) void manager.render?.();
    else if (created) void manager.render?.(false);
    return true;
}
function syncTextCompletionFallback() {
    const live = getLiveContext();
    if (usesPromptManager()) { live?.setExtensionPrompt?.(TEXT_COMPLETION_KEY, '', 0, 0, false, 0); return; }
    live?.setExtensionPrompt?.(TEXT_COMPLETION_KEY, isEnabled() ? getInstructions() : '', 0, 0, false, 0);
}
function createControl() {
    const panel = document.createElement('section');
    panel.id = CONTROL_ID;
    panel.className = 'stplus-character-instructions-panel flex-container flexFlowColumn';
    const heading = document.createElement('strong'); heading.textContent = 'Character Instructions';
    const help = document.createElement('small'); help.textContent = 'Per card. In Chat Completion, enable and reorder “Character Instructions” in the preset Prompt Manager. The text itself is saved only on this character card.';
    const input = document.createElement('textarea');
    input.id = 'stplus-character-instructions-text'; input.rows = 5; input.placeholder = 'Instructions specific to this character…';
    input.addEventListener('input', () => updateInstructions(input.value));
    panel.append(heading, help, input);
    return panel;
}
function mountControl() {
    const tagsPanel = document.getElementById('stplus-character-description-tags-card');
    const description = document.getElementById('descriptionWrapper');
    const anchor = tagsPanel instanceof HTMLElement ? tagsPanel : description;
    if (!(anchor instanceof HTMLElement)) return null;
    let panel = document.getElementById(CONTROL_ID);
    if (!(panel instanceof HTMLElement)) { panel = createControl(); anchor.after(panel); }
    return panel;
}
function refreshControl() {
    const panel = mountControl();
    if (!(panel instanceof HTMLElement)) return;
    const character = getCurrentCharacter();
    panel.hidden = !character || !isEnabled();
    const input = panel.querySelector('#stplus-character-instructions-text');
    if (!panel.hidden && input instanceof HTMLTextAreaElement && document.activeElement !== input) input.value = getInstructions(character);
}
function refreshPrompt() {
    if (isEnabled() || getPromptManager()?.getPromptById?.(PROMPT_ID)) syncPrompt();
    syncTextCompletionFallback();
}
export function initialize(stContext, stSettings) {
    context = stContext; settings = stSettings;
    if (!listenersBound && context?.eventSource?.on) {
        const types = context.eventTypes ?? context.event_types ?? {};
        for (const name of ['APP_READY', 'CHAT_CHANGED', 'CHAT_CREATED', 'CHAT_LOADED', 'CHARACTER_SELECTED', 'CHARACTER_EDITED', 'SETTINGS_UPDATED', 'GENERATION_STARTED']) if (types[name]) context.eventSource.on(types[name], refresh);
        listenersBound = true;
    }
    refresh();
}
export function refresh() { refreshControl(); refreshPrompt(); }
