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

// Keep only the current ordered tag definition. Never cache message content.
let tagMatchers = [];
function compileTagMatchers(tags) {
    if (tagMatchers.length === tags.length && tags.every((tag, i) => tagMatchers[i].tag === tag)) return tagMatchers;
    const boundary = '(?=$|[^\\p{L}\\p{N}_])';
    tagMatchers = tags.map(tag => {
        const escaped = tag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const prefix = '(^|[^\\p{L}\\p{N}_])' + escaped;
        const number = tag.match(/^(.*?)(\d+)\s*$/u);
        return {
            tag,
            exact: new RegExp(prefix + boundary, 'iu'),
            plus: new RegExp(prefix + '\\s*\\+' + boundary, 'iu'),
            range: new RegExp(prefix + '(?=(\\s*-\\s*))', 'giu'),
            end: new RegExp('^' + escaped + boundary, 'iu'),
            family: number?.[1].trim().toLocaleLowerCase(),
            shortEnd: number && new RegExp('^' + number[2] + boundary, 'iu'),
        };
    });
    return tagMatchers;
}

export function findActiveTags(message, tags) {
    const source = String(message ?? '');
    const defined = compileTagMatchers(normalizeTags(tags));
    const active = new Set();
    for (const entry of defined) {
        if (entry.exact.test(source)) active.add(entry.tag);
    }
    if (!source.includes('+') && !source.includes('-')) return active;
    for (const [start, entry] of defined.entries()) {
        if (!active.has(entry.tag)) continue;
        let last = start;
        if (entry.plus.test(source)) last = defined.length - 1;
        else for (const match of source.matchAll(entry.range)) {
            const suffix = source.slice(match.index + match[0].length + match[2].length);
            for (let i = defined.length - 1; i > last; i--) {
                const end = defined[i];
                if (end.end.test(suffix) || (entry.family === end.family && end.shortEnd?.test(suffix))) {
                    last = i;
                    break;
                }
            }
        }
        for (let i = start + 1; i <= last; i++) active.add(defined[i].tag);
    }
    return active;
}

function normalizeHeaderLabel(value) {
    return String(value ?? '')
        .trim()
        // Allow display Markdown to cross the control delimiter, e.g.
        // **Stage 5+[(optional)**. The selector is still the text before [.
        .replace(/^(?:\*{1,3}|_{1,3}|`)+\s*/, '')
        .replace(/\s*(?:\*{1,3}|_{1,3}|`)+$/, '')
        // Support the common Markdown heading form **Stage 1:** as well as
        // **Stage 1**:. At this point the display wrapper is gone.
        .replace(/:\s*$/, '')
        .trim()
        .toLocaleLowerCase();
}

function getTagsFromLabel(value, tags) {
    const label = normalizeHeaderLabel(String(value ?? '')
        .trim()
        .replace(/^(?:[-+]\s*)/, '')
        .replace(/:\s*$/, ''));
    const definedTags = normalizeTags(tags);
    const exactIndex = definedTags.findIndex((candidate) => normalizeHeaderLabel(candidate) === label);
    if (exactIndex >= 0) return [definedTags[exactIndex]];

    if (label.endsWith('+')) {
        const baseLabel = label.slice(0, -1).trim();
        const baseIndex = definedTags.findIndex((candidate) => normalizeHeaderLabel(candidate) === baseLabel);
        if (baseIndex >= 0) return definedTags.slice(baseIndex);
    }

    for (let index = 0; index < definedTags.length - 1; index++) {
        const startTag = definedTags[index];
        const startLabel = normalizeHeaderLabel(startTag);
        if (!label.startsWith(`${startLabel}-`)) continue;
        const rangeEnd = label.slice(startLabel.length + 1).trim();
        const startNumber = startTag.match(/^(.*?)(\d+)\s*$/u);
        for (let endIndex = index + 1; endIndex < definedTags.length; endIndex++) {
            const endTag = definedTags[endIndex];
            const endNumber = endTag.match(/^(.*?)(\d+)\s*$/u);
            const matchesFullTag = normalizeHeaderLabel(endTag) === rangeEnd;
            const matchesShortNumber = startNumber && endNumber
                && normalizeHeaderLabel(startNumber[1]) === normalizeHeaderLabel(endNumber[1])
                && endNumber[2] === rangeEnd;
            if (matchesFullTag || matchesShortNumber) return definedTags.slice(index, endIndex + 1);
        }
    }

    return [];
}

function findMatchingBracket(source, openIndex) {
    let depth = 1;
    for (let index = openIndex + 1; index < source.length; index++) {
        if (source[index] === '[') depth++;
        else if (source[index] === ']' && --depth === 0) return index;
    }
    return -1;
}

function getTagBlockLabel(source, openIndex) {
    const lineStart = source.lastIndexOf('\n', openIndex - 1) + 1;
    const inlineLabel = source.slice(lineStart, openIndex);
    if (inlineLabel.trim()) return { start: lineStart, label: inlineLabel };

    const priorLineEnd = lineStart > 0 ? lineStart - 1 : 0;
    const priorLineStart = source.lastIndexOf('\n', priorLineEnd - 1) + 1;
    const priorLabel = source.slice(priorLineStart, priorLineEnd);
    if (!priorLabel.trim()) return null;
    return { start: priorLineStart, label: priorLabel };
}

function findTaggedBlocks(content, tags) {
    const source = String(content ?? '');
    const blocks = [];
    for (let openIndex = source.indexOf('['); openIndex >= 0;) {
        const labelInfo = getTagBlockLabel(source, openIndex);
        const blockTags = labelInfo ? getTagsFromLabel(labelInfo.label, tags) : [];
        const closeIndex = blockTags.length ? findMatchingBracket(source, openIndex) : -1;
        if (!blockTags.length || closeIndex < 0) {
            openIndex = source.indexOf('[', openIndex + 1);
            continue;
        }
        blocks.push({ tags: blockTags, start: labelInfo.start, openIndex, closeIndex, content: source.slice(openIndex + 1, closeIndex) });
        openIndex = source.indexOf('[', closeIndex + 1);
    }
    return blocks;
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
    const selected = activeTags instanceof Set ? activeTags : new Set(activeTags ?? []);
    const blocks = findTaggedBlocks(source, definedTags);
    if (!blocks.length) return source;
    let cursor = 0;
    let result = '';
    for (const block of blocks) {
        result += source.slice(cursor, block.start);
        // Retained blocks remain self-describing in the outgoing prompt.  The
        // author-visible label and its brackets are meaningful state markers,
        // not merely editor syntax, so preserve the exact original source.
        if (block.tags.some((tag) => selected.has(tag))) result += source.slice(block.start, block.closeIndex + 1);
        cursor = block.closeIndex + 1;
    }
    result += source.slice(cursor);
    // Removing a block can leave its surrounding separators adjacent. Keep a
    // normal paragraph break, but do not emit a growing run of empty lines.
    return result.replace(/\n{3,}/g, '\n\n').trim();
}

export function getFilteredDescription(description, latestMessage, tags, options = {}) {
    const definedTags = normalizeTags(tags);
    const activeTags = expandAdjacentTags(findActiveTags(latestMessage, definedTags), definedTags, options);
    return filterDescriptionByTags(description, activeTags, definedTags);
}

function getActiveTagsForGeneration(botMessage, tags, options) {
    // Only the immediately preceding assistant message may select a tag.
    // World Info is filtered by that selection but never supplies one.
    return expandAdjacentTags(findActiveTags(botMessage, tags), tags, options);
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
    const activeTags = getActiveTagsForGeneration(getLatestBotMessageText(data.chat), cardSettings.tags, cardSettings);
    descriptionPrompt.content = filterWithActiveTags(descriptionPrompt.content, activeTags, cardSettings.tags);
    if (cardSettings.useWorldInfo && pendingWorldInfoContents.length) {
        for (const prompt of data.chat) {
            // World Info is injected as a system prompt (or merged into one
            // when system messages are squashed). Never rewrite historical
            // user or assistant turns: they are conversation data, not prompt
            // configuration, and must reach the API byte-for-byte unchanged.
            if (prompt?.role !== 'system' || typeof prompt.content !== 'string') continue;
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
    const activeTags = getActiveTagsForGeneration(getLatestBotMessageText(), cardSettings.tags, cardSettings);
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
    // system message containing the most configured bracketed Tag blocks. This also
    // works when SillyTavern has merged adjacent system messages.
    let bestPrompt = null;
    let bestScore = 0;
    for (const prompt of chat) {
        if (prompt?.role !== 'system' || typeof prompt.content !== 'string') continue;
        // Prompt-ready Chat Completion payloads omit native identifiers. Active
        // World Info may use the same Tag: headers as the character card, so
        // do not mistake an activated lore entry for the description merely
        // because it appears earlier in the system-message list.
        // A standalone World Info prompt must not be mistaken for the card.
        // When "Squash system messages" is enabled, however, the same prompt
        // legitimately contains both World Info and the character description.
        // In that case it must remain eligible so its tagged card blocks can
        // still be replaced in the final API payload.
        if (worldInfoContents.some((content) => content && prompt.content.trim() === content.trim())) continue;
        const matchedTags = new Set(findTaggedBlocks(prompt.content, tags).flatMap((block) => block.tags));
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
    help.textContent = 'Per card. Use Tag [content] blocks; only active blocks are sent, including their labels and brackets. Labels may be plain, list-style, Markdown-bold, colon-separated, or on the previous line. Ranges work in triggers and labels: Stage 0-3 and Stage 0+.';
    const input = document.createElement('textarea');
    input.id = 'stplus-character-description-tag-list';
    input.rows = 3;
    input.placeholder = 'Stage 0\nStage 1\nUserRel 1';
    const options = document.createElement('div');
    options.className = 'stplus-character-description-tag-options flex-container';
    const preceding = createOption('stplus-character-description-tag-preceding', 'Include preceding tag', 'includePreceding');
    const succeeding = createOption('stplus-character-description-tag-succeeding', 'Include succeeding tag', 'includeSucceeding');
    const worldInfo = createOption('stplus-character-description-tag-world-info', 'Filter triggered World Info using the latest-message tags', 'useWorldInfo');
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
