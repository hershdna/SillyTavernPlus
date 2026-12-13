import { writeExtensionField } from '/scripts/extensions.js';

const CARD_SETTINGS_KEY = 'stplus_character_description_tags';
const CONTROL_ID = 'stplus-character-description-tags-card';

let context = null;
let settings = null;
let listenerBound = false;
let cardWriteInFlight = null;
let pendingCardWrite = null;
let pendingWorldInfoContents = [];

export function normalizeTags(tags) {
    const values = Array.isArray(tags) ? tags : String(tags ?? '').split(/[\n,]/);
    const seen = new Set();
    return values
        .map((tag) => String(tag ?? '').trim())
        .filter((tag) => {
            if (!tag || seen.has(tag)) return false;
            seen.add(tag);
            return true;
        });
}

function isEnabled() {
    return settings?.characterDescriptionTagFilterEnabled !== false;
}

function getLiveContext() {
    return (typeof window !== 'undefined' ? window.SillyTavern?.getContext?.() : null) ?? context;
}

function getDefinedTags() {
    return getCardSettings().tags;
}

function getCurrentCharacter() {
    const liveContext = getLiveContext();
    const characterId = Number(liveContext?.characterId);
    return Number.isInteger(characterId) ? liveContext?.characters?.[characterId] ?? null : null;
}

function normalizeCardSettings(value) {
    const source = value && typeof value === 'object' ? value : {};
    return {
        tags: normalizeTags(source.tags),
        includePreceding: source.includePreceding === true,
        includeSucceeding: source.includeSucceeding === true,
        useWorldInfo: source.useWorldInfo === true,
    };
}

function getCardSettings(character = getCurrentCharacter()) {
    return normalizeCardSettings(character?.data?.extensions?.[CARD_SETTINGS_KEY]);
}

function updateCurrentCardSettings(update) {
    const liveContext = getLiveContext();
    const character = getCurrentCharacter();
    const characterId = Number(liveContext?.characterId);
    if (!character || !Number.isInteger(characterId)) return;
    const next = normalizeCardSettings({ ...getCardSettings(character), ...update });
    character.data ??= {};
    character.data.extensions ??= {};
    character.data.extensions[CARD_SETTINGS_KEY] = next;
    scheduleCardSave(characterId, next);
}

function scheduleCardSave(characterId, value) {
    // Write immediately so a card switch or refresh cannot discard the last
    // edit. Coalesce rapid typing into at most one follow-up server write.
    pendingCardWrite = { characterId, value: normalizeCardSettings(value) };
    if (cardWriteInFlight) return;
    cardWriteInFlight = (async () => {
        while (pendingCardWrite) {
            const next = pendingCardWrite;
            pendingCardWrite = null;
            await writeExtensionField(next.characterId, CARD_SETTINGS_KEY, next.value);
        }
    })().catch((error) => {
        console.error('[SillyTavernPlus] Failed to save character description tags', error);
    }).finally(() => {
        cardWriteInFlight = null;
        if (pendingCardWrite) scheduleCardSave(pendingCardWrite.characterId, pendingCardWrite.value);
    });
}

function getLatestBotMessageText(promptChat = []) {
    // The prompt-ready event contains the exact serialized conversation that
    // reaches the API. Context can lag behind it after a swipe or branch jump.
    const serializedChat = Array.isArray(promptChat) ? promptChat : [];
    const lastUserIndex = serializedChat.map((message) => message?.role).lastIndexOf('user');
    const priorConversation = lastUserIndex >= 0 ? serializedChat.slice(0, lastUserIndex) : serializedChat;
    const latestSerializedBot = [...priorConversation].reverse().find((message) => (
        message?.role === 'assistant'
        && typeof message?.content === 'string'
    ));
    if (latestSerializedBot) return latestSerializedBot.content;

    // Fallback for prompt formats that do not serialize conversation turns.
    const chat = Array.isArray(getLiveContext()?.chat) ? getLiveContext().chat : [];
    const latestBotMessage = [...chat].reverse().find((message) => (
        message?.is_system !== true
        && (message?.is_user === false || message?.role === 'assistant')
        && typeof message?.mes === 'string'
    ));
    return latestBotMessage?.mes ?? '';
}

export function findActiveTags(message, tags) {
    const source = String(message ?? '');
    const definedTags = normalizeTags(tags);
    const active = new Set();
    for (const tag of definedTags) {
        // Tags may appear in normal prose or in a generated comment block.
        // Bound the match so a shorter tag ("Stage 1") cannot match the start
        // of another defined state ("Stage 10").
        const escapedTag = tag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const pattern = new RegExp(`(^|[^\\p{L}\\p{N}_])${escapedTag}(?=$|[^\\p{L}\\p{N}_])`, 'iu');
        if (pattern.test(source)) active.add(tag);
    }
    for (const [startIndex, startTag] of definedTags.entries()) {
        const escapedStart = startTag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const prefix = `(^|[^\\p{L}\\p{N}_])${escapedStart}\\s*`;
        if (new RegExp(`${prefix}\\+(?=$|[^\\p{L}\\p{N}_])`, 'iu').test(source)) {
            definedTags.slice(startIndex).forEach((tag) => active.add(tag));
        }
        for (let endIndex = startIndex + 1; endIndex < definedTags.length; endIndex++) {
            const endTag = definedTags[endIndex];
            const candidates = [endTag];
            const startNumber = startTag.match(/^(.*?)(\d+)\s*$/u);
            const endNumber = endTag.match(/^(.*?)(\d+)\s*$/u);
            if (startNumber && endNumber && startNumber[1].trim().toLocaleLowerCase() === endNumber[1].trim().toLocaleLowerCase()) {
                candidates.push(endNumber[2]);
            }
            const rangeEnd = candidates
                .sort((a, b) => b.length - a.length)
                .map((candidate) => candidate.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
                .join('|');
            if (new RegExp(`${prefix}-\\s*(?:${rangeEnd})(?=$|[^\\p{L}\\p{N}_])`, 'iu').test(source)) {
                definedTags.slice(startIndex, endIndex + 1).forEach((tag) => active.add(tag));
            }
        }
    }
    return active;
}

function normalizeHeaderLabel(value) {
    return String(value ?? '')
        .trim()
        .replace(/^(?:\*{1,3}|_{1,3}|`)+\s*/, '')
        .replace(/\s*(?:\*{1,3}|_{1,3}|`)+$/, '')
        .trim()
        .toLocaleLowerCase();
}

function getHeaderInfo(line, tags) {
    // A heading may be plain ("Stage 2:"), list-style ("- Stage 2:"),
    // or Markdown-emphasized ("-**Stage 2**:"). The colon is required.
    const match = String(line).match(/^\s*(?:[-+]\s*)?([^:\n]+?)\s*:\s*/);
    if (!match) return { isHeader: false, tag: null };
    const label = normalizeHeaderLabel(match[1]);
    const tag = normalizeTags(tags).find((candidate) => normalizeHeaderLabel(candidate) === label) ?? null;
    return { isHeader: true, tag };
}

export function expandAdjacentTags(activeTags, tags, options = {}) {
    const definedTags = normalizeTags(tags);
    const active = activeTags instanceof Set ? activeTags : new Set(activeTags ?? []);
    const expanded = new Set(active);
    for (const tag of active) {
        const index = definedTags.indexOf(tag);
        if (index < 0) continue;
        if (options.includePreceding === true && index > 0) expanded.add(definedTags[index - 1]);
        if (options.includeSucceeding === true && index < definedTags.length - 1) expanded.add(definedTags[index + 1]);
    }
    return expanded;
}

export function filterDescriptionByTags(description, activeTags, tags) {
    const source = String(description ?? '');
    const definedTags = normalizeTags(tags);
    if (!source || !definedTags.length) return source;

    const sections = [];
    let section = { tag: null, lines: [] };
    for (const line of source.split(/\r?\n/)) {
        const header = getHeaderInfo(line, definedTags);
        // Every colon-terminated heading begins a new category. Undefined headers
        // remain unfiltered, but must not be swallowed by a preceding pruned
        // recognized category.
        if (header.isHeader) {
            sections.push(section);
            section = { tag: header.tag, lines: [line] };
        } else {
            section.lines.push(line);
        }
    }
    sections.push(section);

    const selected = activeTags instanceof Set ? activeTags : new Set(activeTags ?? []);
    return sections
        .filter((entry) => entry.tag === null || selected.has(entry.tag))
        .map((entry) => entry.lines.join('\n'))
        .join('\n')
        .trim();
}

export function getFilteredDescription(description, latestMessage, tags, options = {}) {
    const definedTags = normalizeTags(tags);
    const activeTags = expandAdjacentTags(findActiveTags(latestMessage, definedTags), definedTags, options);
    return filterDescriptionByTags(description, activeTags, definedTags);
}

function getActiveWorldInfoText() {
    return pendingWorldInfoContents
        .map((content) => getWorldInfoTriggerText(content, getDefinedTags()))
        .join('\n');
}

function getWorldInfoTriggerText(content, tags) {
    // A tagged World Info section must not activate itself merely because its
    // own `Tag:` heading is present. Keep only untagged text (such as a
    // marker comment) as the trigger source; then apply the final active set
    // to both the card description and the World Info section contents.
    const lines = [];
    let insideDefinedTag = false;
    for (const line of String(content ?? '').split(/\r?\n/)) {
        const header = getHeaderInfo(line, tags);
        if (header.isHeader) {
            insideDefinedTag = Boolean(header.tag);
            if (!insideDefinedTag) lines.push(line);
        } else if (!insideDefinedTag) {
            lines.push(line);
        }
    }
    return lines.join('\n');
}

function getActiveTagsForGeneration(botMessage, worldInfoText, tags, options) {
    return expandAdjacentTags(findActiveTags(`${botMessage}\n${worldInfoText}`, tags), tags, options);
}

function filterWithActiveTags(content, activeTags, tags) {
    return filterDescriptionByTags(content, activeTags, tags);
}

function filterWorldInfoContent(content, activeTags, tags) {
    let filtered = String(content ?? '');
    for (const worldInfoContent of pendingWorldInfoContents) {
        if (!worldInfoContent || !filtered.includes(worldInfoContent)) continue;
        filtered = filtered.replaceAll(worldInfoContent, filterWithActiveTags(worldInfoContent, activeTags, tags));
    }
    return filtered;
}

function consumeWorldInfoEntries(entries) {
    pendingWorldInfoContents = Array.isArray(entries)
        ? entries.map((entry) => String(entry?.content ?? '').trim()).filter(Boolean)
        : [];
}

function clearPendingWorldInfo() {
    pendingWorldInfoContents = [];
}

function handleChatCompletionPrompt(data) {
    if (!isEnabled() || !Array.isArray(data?.chat)) return;
    const cardSettings = getCardSettings();
    if (!cardSettings.tags.length) return;
    const descriptionPrompt = findDescriptionPrompt(data.chat, cardSettings.tags, cardSettings.useWorldInfo ? pendingWorldInfoContents : []);
    if (!descriptionPrompt) return;
    const worldInfoText = cardSettings.useWorldInfo ? getActiveWorldInfoText() : '';
    const activeTags = getActiveTagsForGeneration(getLatestBotMessageText(data.chat), worldInfoText, cardSettings.tags, cardSettings);
    descriptionPrompt.content = filterWithActiveTags(descriptionPrompt.content, activeTags, cardSettings.tags);
    if (cardSettings.useWorldInfo && pendingWorldInfoContents.length) {
        for (const prompt of data.chat) {
            if (prompt === descriptionPrompt || typeof prompt?.content !== 'string') continue;
            prompt.content = filterWorldInfoContent(prompt.content, activeTags, cardSettings.tags);
        }
    }
    clearPendingWorldInfo();
}

function handleTextCompletionPrompt(data) {
    // Text Completion builds a single story string rather than the structured
    // chat payload used by Chat Completion. SillyTavern exposes the character
    // description immediately before that string is combined, which lets us
    // filter the outgoing prompt without mutating the saved character card.
    if (!isEnabled() || typeof data?.description !== 'string') return;
    const cardSettings = getCardSettings();
    if (!cardSettings.tags.length) return;
    const worldInfoText = cardSettings.useWorldInfo
        ? [getActiveWorldInfoText(), getWorldInfoTriggerText(data.worldInfoBefore, cardSettings.tags), getWorldInfoTriggerText(data.worldInfoAfter, cardSettings.tags)].filter(Boolean).join('\n')
        : '';
    const activeTags = getActiveTagsForGeneration(getLatestBotMessageText(), worldInfoText, cardSettings.tags, cardSettings);
    data.description = filterWithActiveTags(data.description, activeTags, cardSettings.tags);
    if (cardSettings.useWorldInfo && pendingWorldInfoContents.length) {
        for (const key of ['worldInfoBefore', 'worldInfoAfter', 'generatedPromptCache', 'mesExmString', 'beforeScenarioAnchor', 'afterScenarioAnchor', 'storyString']) {
            if (typeof data[key] === 'string') data[key] = filterWorldInfoContent(data[key], activeTags, cardSettings.tags);
        }
    }
    clearPendingWorldInfo();
}

function findDescriptionPrompt(chat, tags, worldInfoContents = []) {
    // Prompt identifiers exist before ChatCompletion#getChat(), but SillyTavern
    // intentionally removes them from the public prompt-ready payload.
    const identified = chat.find((prompt) => prompt?.identifier === 'charDescription' && typeof prompt.content === 'string');
    if (identified) return identified;

    // The serialized payload retains content. The character description is the
    // system message containing the most configured Tag: headers. This also
    // works when SillyTavern has merged adjacent system messages.
    let bestPrompt = null;
    let bestScore = 0;
    for (const prompt of chat) {
        if (prompt?.role !== 'system' || typeof prompt.content !== 'string') continue;
        // Prompt-ready Chat Completion payloads omit native identifiers. Active
        // World Info may use the same Tag: headers as the character card, so
        // do not mistake an activated lore entry for the description merely
        // because it appears earlier in the system-message list.
        if (worldInfoContents.some((content) => content && prompt.content.includes(content))) continue;
        const matchedTags = new Set();
        for (const line of prompt.content.split(/\r?\n/)) {
            const header = getHeaderInfo(line, tags);
            if (header.tag) matchedTags.add(header.tag);
        }
        if (matchedTags.size > bestScore) {
            bestPrompt = prompt;
            bestScore = matchedTags.size;
        }
    }
    return bestPrompt;
}

function createControl() {
    const panel = document.createElement('section');
    panel.id = CONTROL_ID;
    panel.className = 'stplus-character-description-tag-panel flex-container flexFlowColumn';

    const heading = document.createElement('strong');
    heading.textContent = 'Description tags';
    const help = document.createElement('small');
    help.textContent = 'Per card. One tag per line. Latest bot-message tags activate matching Tag: sections. Ranges: Stage 0-3 and Stage 0+. World Info uses markers outside its Tag: sections.';
    const input = document.createElement('textarea');
    input.id = 'stplus-character-description-tag-list';
    input.rows = 3;
    input.placeholder = 'Stage 0\nStage 1\nUserRel 1';
    const options = document.createElement('div');
    options.className = 'stplus-character-description-tag-options flex-container';
    const preceding = createOption('stplus-character-description-tag-preceding', 'Include preceding tag', 'includePreceding');
    const succeeding = createOption('stplus-character-description-tag-succeeding', 'Include succeeding tag', 'includeSucceeding');
    const worldInfo = createOption('stplus-character-description-tag-world-info', 'Use triggered World Info as tags and filter its tagged sections', 'useWorldInfo');
    options.append(preceding, succeeding, worldInfo);
    input.addEventListener('input', () => updateCurrentCardSettings({ tags: normalizeTags(input.value) }));
    panel.append(heading, help, input, options);
    return panel;
}

function createOption(id, labelText, key) {
    const label = document.createElement('label');
    label.className = 'checkbox_label stplus-character-description-tag-option';
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.id = id;
    input.addEventListener('input', () => updateCurrentCardSettings({ [key]: input.checked }));
    label.append(input, document.createTextNode(labelText));
    return label;
}

function mountControl() {
    const descriptionWrapper = document.getElementById('descriptionWrapper');
    if (!(descriptionWrapper instanceof HTMLElement)) return null;
    let panel = document.getElementById(CONTROL_ID);
    if (!(panel instanceof HTMLElement)) {
        panel = createControl();
        descriptionWrapper.after(panel);
    }
    return panel;
}

function refreshControl() {
    const panel = mountControl();
    if (!(panel instanceof HTMLElement)) return;
    const character = getCurrentCharacter();
    panel.hidden = !character || !isEnabled();
    if (panel.hidden) return;
    const cardSettings = getCardSettings(character);
    const input = panel.querySelector('#stplus-character-description-tag-list');
    const preceding = panel.querySelector('#stplus-character-description-tag-preceding');
    const succeeding = panel.querySelector('#stplus-character-description-tag-succeeding');
    const worldInfo = panel.querySelector('#stplus-character-description-tag-world-info');
    if (input instanceof HTMLTextAreaElement && document.activeElement !== input) input.value = cardSettings.tags.join('\n');
    if (preceding instanceof HTMLInputElement) preceding.checked = cardSettings.includePreceding;
    if (succeeding instanceof HTMLInputElement) succeeding.checked = cardSettings.includeSucceeding;
    if (worldInfo instanceof HTMLInputElement) worldInfo.checked = cardSettings.useWorldInfo;
}

export function initialize(stContext, stSettings) {
    context = stContext;
    settings = stSettings;
    if (listenerBound) return;
    if (!context?.eventSource?.on) return;
    const chatEvent = context?.eventTypes?.CHAT_COMPLETION_PROMPT_READY;
    const textEvent = context?.eventTypes?.GENERATE_BEFORE_COMBINE_PROMPTS;
    const worldInfoEvent = context?.eventTypes?.WORLD_INFO_ACTIVATED;
    const generationStartedEvent = context?.eventTypes?.GENERATION_STARTED;
    if (chatEvent) context.eventSource.on(chatEvent, handleChatCompletionPrompt);
    if (textEvent) context.eventSource.on(textEvent, handleTextCompletionPrompt);
    if (worldInfoEvent) context.eventSource.on(worldInfoEvent, consumeWorldInfoEntries);
    if (generationStartedEvent) context.eventSource.on(generationStartedEvent, clearPendingWorldInfo);
    listenerBound = true;
    if (typeof document !== 'undefined') refreshControl();
}

export function refresh() {
    refreshControl();
}
