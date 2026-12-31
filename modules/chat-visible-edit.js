const EDITING_CLASS = 'stplus-visible-editing';
const ACTIONS_CLASS = 'stplus-visible-edit-actions';
const ACTION_HOST_CLASS = 'stplus-visible-edit-action-host';
const NATIVE_ACTIONS_CLASS = 'stplus-native-edit-actions';
const EDIT_MODE_TOGGLE_CLASS = 'stplus-edit-mode-toggle';
const RELOCATED_MESSAGE_MENU_CLASS = 'stplus-relocated-message-menu';
const EDIT_MODE_STORAGE_KEY = 'stplus-formatted-edit-mode';
const RELOCATED_NATIVE_ACTIONS_CLASS = 'stplus-relocated-native-edit-buttons';

let context = null;
let settings = null;
let activeEdit = null;
let activeVanillaEdit = null;
let listenersBound = false;
let editMode = 'vanilla';
let forcingVanillaEdit = false;
let nativeEditObserver = null;
let nativeEditRelocationScheduled = false;
const nativeEditActionParents = new WeakMap();
const nativeEditActionContainerParents = new WeakMap();
const relocatedMessageMenuParents = new WeakMap();

function isEnabled() {
    return settings?.formattedMessageEditEnabled !== false;
}

function loadEditMode() {
    try {
        const savedMode = window.localStorage.getItem(EDIT_MODE_STORAGE_KEY);
        editMode = ['vanilla', 'formatted', 'formatted-destructive'].includes(savedMode)
            ? savedMode
            : 'vanilla';
    } catch {
        editMode = 'vanilla';
    }
}

function setEditMode(mode) {
    editMode = ['vanilla', 'formatted', 'formatted-destructive'].includes(mode)
        ? mode
        : 'vanilla';
    try {
        window.localStorage.setItem(EDIT_MODE_STORAGE_KEY, editMode);
    } catch {
        // A restricted storage context should not disable editing.
    }
    updateEditModeToggles();
}

function isFormattedEditMode() {
    return editMode === 'formatted' || editMode === 'formatted-destructive';
}

function nextEditMode() {
    if (editMode === 'vanilla') return 'formatted';
    if (editMode === 'formatted') return 'formatted-destructive';
    return 'vanilla';
}

function getLiveContext() {
    // SillyTavern replaces its chat array while loading a chat or navigating
    // a branch. The extension context captured at initialization can then
    // still point at the old array, which made edits look correct in the DOM
    // until a swipe re-rendered from the real, unedited message.
    try {
        return globalThis.SillyTavern?.getContext?.() ?? context;
    } catch {
        return context;
    }
}

function getChat() {
    const liveContext = getLiveContext();
    return Array.isArray(liveContext?.chat) ? liveContext.chat : [];
}

function getMessageId(messageElement) {
    const value = Number.parseInt(messageElement?.getAttribute('mesid') ?? '', 10);
    return Number.isInteger(value) && value >= 0 ? value : null;
}

function getActiveSwipeIndex(message) {
    const swipeCount = Array.isArray(message?.swipes) ? message.swipes.length : 0;
    const swipeId = Number.parseInt(message?.swipe_id, 10);
    return Number.isInteger(swipeId) && swipeId >= 0 && swipeId < swipeCount ? swipeId : 0;
}

function cloneEditValue(value) {
    if (value === undefined) return undefined;
    if (typeof structuredClone === 'function') return structuredClone(value);
    return JSON.parse(JSON.stringify(value));
}

function captureVanillaEditSource(messageElement) {
    const messageId = getMessageId(messageElement);
    const message = messageId === null ? null : getChat()[messageId];
    if (!message) return;
    const swipeId = getActiveSwipeIndex(message);
    activeVanillaEdit = {
        messageElement,
        messageId,
        message,
        swipeId,
        mes: message.mes,
        extra: cloneEditValue(message.extra ?? {}),
        swipe: Array.isArray(message.swipes) ? message.swipes[swipeId] : undefined,
        swipeInfo: Array.isArray(message.swipe_info) ? cloneEditValue(message.swipe_info[swipeId] ?? {}) : undefined,
    };
}

function restoreVanillaEditSource(messageElement, snapshot = activeVanillaEdit) {
    if (!snapshot || getMessageId(messageElement) !== snapshot.messageId) return false;
    if (activeVanillaEdit === snapshot) activeVanillaEdit = null;

    const message = getChat()[snapshot.messageId];
    // Native cancellation can replace the message object itself. The chat
    // slot and active swipe still identify the same edit target, so do not
    // reject the source snapshot merely because that transient replacement
    // occurred.
    if (!message || getActiveSwipeIndex(message) !== snapshot.swipeId) return false;

    message.mes = snapshot.mes;
    message.extra = cloneEditValue(snapshot.extra);
    if (Array.isArray(message.swipes) && snapshot.swipeId < message.swipes.length) {
        message.swipes[snapshot.swipeId] = snapshot.swipe;
    }
    if (Array.isArray(message.swipe_info) && snapshot.swipeId < message.swipe_info.length) {
        message.swipe_info[snapshot.swipeId] = cloneEditValue(snapshot.swipeInfo);
    }
    // Native cancellation may replace the whole .mes element. Resolve its
    // current rendered text by message ID rather than using the now-detached
    // element that was open when the user started editing.
    const currentText = document.querySelector(`.mes[mesid="${snapshot.messageId}"] .mes_text`);
    if (currentText instanceof HTMLElement) {
        rerenderEditedMessage({ messageId: snapshot.messageId, messageText: currentText }, message);
    }
    return true;
}

function restoreVanillaEditSourceAfterNativeCancel(messageElement, snapshot) {
    if (!snapshot) return;
    if (activeVanillaEdit === snapshot) activeVanillaEdit = null;
    // Native cancel has a deferred render path. Let it complete before
    // putting the preserved source back, otherwise it can flatten the DOM
    // again immediately after this module restores it.
    const restore = () => restoreVanillaEditSource(messageElement, snapshot);
    if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(() => requestAnimationFrame(restore));
    } else {
        window.setTimeout(restore, 0);
    }
}

function getEditableTextNodes(root) {
    const nodes = [];
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
        const parent = node.parentElement;
        if (!parent || parent.closest('script, style')) continue;

        let hidden = false;
        for (let element = parent; element && element !== root; element = element.parentElement) {
            const styles = getComputedStyle(element);
            if (styles.display === 'none' || styles.visibility === 'hidden') {
                hidden = true;
                break;
            }
        }
        if (!hidden && node.nodeValue) nodes.push(node);
    }
    return nodes;
}

const EDITABLE_BLOCK_TAGS = new Set([
    'address', 'article', 'aside', 'blockquote', 'div', 'dl', 'fieldset',
    'figcaption', 'figure', 'footer', 'form', 'h1', 'h2', 'h3', 'h4', 'h5',
    'h6', 'header', 'hr', 'li', 'main', 'nav', 'ol', 'p', 'pre', 'section',
    'table', 'ul',
]);

function isHiddenEditableNode(node, root) {
    const parent = node?.parentElement;
    if (!parent || parent.closest('script, style')) return true;
    for (let element = parent; element && element !== root; element = element.parentElement) {
        const styles = getComputedStyle(element);
        if (styles.display === 'none' || styles.visibility === 'hidden') return true;
    }
    return false;
}

function getEditableRenderedParts(root) {
    const parts = [];
    const appendBreak = () => {
        if (!parts.length || parts.at(-1).text.endsWith('\n')) return;
        parts.push({ text: '\n', node: null, isBreak: true });
    };
    const visit = (node) => {
        if (node.nodeType === Node.TEXT_NODE) {
            if (!isHiddenEditableNode(node, root) && node.nodeValue) {
                parts.push({ text: node.nodeValue, node, isBreak: false });
            }
            return;
        }
        if (node.nodeType !== Node.ELEMENT_NODE || isHiddenEditableNode(node, root)) return;

        const tagName = node.tagName.toLowerCase();
        if (tagName === 'br') {
            appendBreak();
            return;
        }
        if (tagName === 'script' || tagName === 'style') return;
        if (node !== root && EDITABLE_BLOCK_TAGS.has(tagName)) appendBreak();
        node.childNodes.forEach(visit);
    };
    root.childNodes.forEach(visit);
    return parts;
}

function collectRenderedText(root) {
    return getEditableRenderedParts(root).map((part) => part.text).join('');
}

function maskSourceMarkup(source) {
    const masked = source.split('');
    const mask = (start, end) => {
        for (let index = start; index < end; index++) masked[index] = '\0';
    };

    for (let index = 0; index < source.length; index++) {
        if (source.startsWith('<!--', index)) {
            const end = source.indexOf('-->', index + 4);
            const boundary = end === -1 ? source.length : end + 3;
            mask(index, boundary);
            index = boundary - 1;
            continue;
        }

        // Mask HTML tags while leaving Markdown syntax intact. The latter is
        // important because the visible word in `*emphasis*` still exists in
        // the source and can be mapped without removing its delimiters.
        if (source[index] === '<' && /[A-Za-z/!?]/.test(source[index + 1] ?? '')) {
            const end = source.indexOf('>', index + 1);
            if (end !== -1) {
                mask(index, end + 1);
                index = end;
            }
        }
    }
    return masked.join('');
}

/**
 * SillyTavern's formatter can change the visible spelling of a source
 * character. For example, a source `...` is rendered as the single-character
 * ellipsis `…`. Keep a reversible, offset-aware normalized view so edits can
 * still be applied to the original Markdown/HTML source.
 */
function normalizeMappingText(text) {
    const normalizedUnits = [];
    const normalizedToOriginal = [0];
    const originalToNormalized = new Array(text.length + 1);
    let originalOffset = 0;
    let normalizedOffset = 0;

    const decodeEntity = (entity) => {
        const named = {
            '&amp;': '&',
            '&lt;': '<',
            '&gt;': '>',
            '&quot;': '"',
            '&#39;': "'",
            '&apos;': "'",
            '&nbsp;': ' ',
        };
        if (named[entity]) return named[entity];
        const decimal = entity.match(/^&#(\d+);$/);
        const hexadecimal = entity.match(/^&#x([\da-f]+);$/i);
        const codePoint = decimal ? Number(decimal[1]) : hexadecimal ? Number.parseInt(hexadecimal[1], 16) : null;
        if (!Number.isInteger(codePoint) || codePoint < 0 || codePoint > 0x10ffff) return null;
        try {
            return String.fromCodePoint(codePoint);
        } catch {
            return null;
        }
    };

    while (originalOffset < text.length) {
        const originalStart = originalOffset;
        let originalEnd = originalOffset + 1;
        let replacement = text[originalOffset];
        if (replacement === '&') {
            const entityEnd = text.indexOf(';', originalOffset + 1);
            if (entityEnd !== -1 && entityEnd - originalOffset <= 12) {
                const decoded = decodeEntity(text.slice(originalOffset, entityEnd + 1));
                if (decoded !== null) {
                    originalEnd = entityEnd + 1;
                    replacement = decoded;
                }
            }
        }
        if (originalEnd === originalStart + 1) {
            const character = text.slice(originalStart, originalEnd);
            replacement = character === '…' ? '...' : character === '\u00a0' ? ' ' : character;
        }
        const replacementUnits = replacement.split('');

        for (let offset = originalStart; offset < originalEnd; offset++) {
            originalToNormalized[offset] = normalizedOffset;
        }
        originalToNormalized[originalEnd] = normalizedOffset + replacementUnits.length;

        replacementUnits.forEach((unit, index) => {
            normalizedUnits.push(unit);
            normalizedToOriginal.push(index === replacementUnits.length - 1 ? originalEnd : originalStart);
        });
        originalOffset = originalEnd;
        normalizedOffset += replacementUnits.length;
    }
    originalToNormalized[text.length] = normalizedOffset;

    return {
        text: normalizedUnits.join(''),
        normalizedToOriginal,
        originalToNormalized,
    };
}

function buildRenderedSourceMap(source, root) {
    const sourceView = normalizeMappingText(maskSourceMarkup(source));
    const segments = [];
    const parts = getEditableRenderedParts(root);
    let renderedOffset = 0;
    let sourceCursor = 0;

    for (const part of parts) {
        const text = part.text;
        const renderedText = normalizeMappingText(text);
        const normalizedStart = sourceView.text.indexOf(renderedText.text, sourceCursor);
        const mapped = normalizedStart !== -1;
        const sourceStart = mapped ? sourceView.normalizedToOriginal[normalizedStart] : null;
        const sourceEnd = mapped
            ? sourceView.normalizedToOriginal[normalizedStart + renderedText.text.length]
            : null;
        const sourceOffsets = mapped
            ? Array.from({ length: text.length + 1 }, (_, offset) =>
                sourceView.normalizedToOriginal[normalizedStart + renderedText.originalToNormalized[offset]])
            : null;
        const segment = {
            renderedStart: renderedOffset,
            renderedEnd: renderedOffset + text.length,
            sourceStart,
            sourceEnd,
            sourceOffsets,
            isBreak: part.isBreak,
        };
        segments.push(segment);
        renderedOffset += text.length;
        if (mapped) sourceCursor = normalizedStart + renderedText.text.length;
    }

    // A formatter can render a source separator such as `</p><p>` or `<br>`
    // as a visual line break. If it did not correspond to a literal newline,
    // map that break to the source gap between its neighbouring text nodes so
    // deleting it merges the lines cleanly instead of making the edit fail.
    for (let index = 0; index < segments.length; index++) {
        const segment = segments[index];
        if (!segment.isBreak || segment.sourceStart !== null) continue;
        const previous = segments.slice(0, index).reverse().find((candidate) => candidate.sourceEnd !== null);
        const next = segments.slice(index + 1).find((candidate) => candidate.sourceStart !== null);
        if (!previous || !next || previous.sourceEnd > next.sourceStart) continue;
        const separator = source.slice(previous.sourceEnd, next.sourceStart);
        if (!separator || /[^\s<>/A-Za-z\d="'`.:;#_-]/.test(separator)) continue;
        segment.sourceStart = previous.sourceEnd;
        segment.sourceEnd = next.sourceStart;
        segment.sourceOffsets = [segment.sourceStart, segment.sourceEnd];
    }

    return {
        renderedText: parts.map((part) => part.text).join(''),
        segments,
        complete: segments.every((segment) => segment.sourceStart !== null),
    };
}

function getSourceBoundary(sourceMap, renderedOffset, preferEnd = false) {
    for (let index = 0; index < sourceMap.segments.length; index++) {
        const segment = sourceMap.segments[index];
        if (renderedOffset < segment.renderedStart || renderedOffset > segment.renderedEnd) continue;
        // At a boundary between rendered text nodes, a start belongs after
        // the source whitespace separating those nodes. An end belongs before
        // it. Choosing the first segment for both cases moves newly added
        // markup across paragraph/newline boundaries after reload.
        if (!preferEnd && renderedOffset === segment.renderedEnd) {
            const next = sourceMap.segments[index + 1];
            if (next?.renderedStart === renderedOffset && next.sourceStart !== null) continue;
        }
        const offset = renderedOffset - segment.renderedStart;
        if (segment.sourceOffsets) return segment.sourceOffsets[offset];
        return segment.sourceStart + offset;
    }

    const mappedSegments = sourceMap.segments.filter((segment) => segment.sourceStart !== null);
    if (!mappedSegments.length) return null;
    return preferEnd ? mappedSegments.at(-1).sourceEnd : mappedSegments[0].sourceStart;
}

function getVisibleTextHunk(before, after) {
    let start = 0;
    while (start < before.length && start < after.length && before[start] === after[start]) start++;

    let beforeEnd = before.length;
    let afterEnd = after.length;
    while (beforeEnd > start && afterEnd > start && before[beforeEnd - 1] === after[afterEnd - 1]) {
        beforeEnd--;
        afterEnd--;
    }

    return {
        renderedStart: start,
        renderedEnd: beforeEnd,
        insertedText: after.slice(start, afterEnd),
    };
}

function hunkTouchesUnmappedRenderedText(sourceMap, hunk) {
    const isInsertion = hunk.renderedStart === hunk.renderedEnd;
    return sourceMap.segments.some((segment) => {
        if (segment.sourceStart !== null) return false;
        // A deletion/replacement is unsafe whenever it removes text from a
        // rendered-only node. For an insertion, only reject a caret that is
        // actually inside that node; its edge can be mapped to the adjacent
        // real source text.
        return isInsertion
            ? hunk.renderedStart > segment.renderedStart && hunk.renderedStart < segment.renderedEnd
            : segment.renderedStart < hunk.renderedEnd && segment.renderedEnd > hunk.renderedStart;
    });
}

function getUnmappedSourceEnvelope(sourceMap, hunk) {
    // When a formatter adds or transforms a rendered section, the text may
    // not have an individual source segment. A deletion/replacement still has
    // an exact source interval if it sits between two mapped neighbours.
    // Preserve all source outside those anchors and replace only that gap.
    if (hunk.renderedStart === hunk.renderedEnd) return null;
    const previous = sourceMap.segments
        .filter((segment) => segment.sourceEnd !== null && segment.renderedEnd <= hunk.renderedStart)
        .at(-1);
    const next = sourceMap.segments
        .find((segment) => segment.sourceStart !== null && segment.renderedStart >= hunk.renderedEnd);
    if (!previous || !next || previous.sourceEnd > next.sourceStart) return null;
    return { start: previous.sourceEnd, end: next.sourceStart };
}

function escapeInsertedText(text) {
    return text
        .replaceAll('&', '&amp;')
        .replaceAll('<', '&lt;')
        .replaceAll('>', '&gt;');
}

function looksLikeSourceMarkup(text) {
    if (typeof text !== 'string' || !text.includes('<')) return false;
    return /<!--[\s\S]*?-->|<\/?[A-Za-z][^>]*>/i.test(text);
}

function getInsertedSourceText(edit, text) {
    // A pasted HTML/CSS block is already the source representation the chat
    // formatter should receive. Keep ordinary typed angle brackets escaped so
    // visible text editing remains safe, while allowing explicit markup to be
    // applied when the user pastes or inserts a complete HTML block.
    return edit?.allowMarkupPaste || looksLikeSourceMarkup(text)
        ? text
        : escapeInsertedText(text);
}

function applyVisibleTextEdit(edit, currentRenderedText) {
    if (currentRenderedText === edit.sourceMap.renderedText) return edit.originalSource;

    const hunk = getVisibleTextHunk(edit.sourceMap.renderedText, currentRenderedText);
    const ranges = edit.sourceMap.segments
        .filter((segment) => segment.sourceStart !== null
            && segment.renderedStart < hunk.renderedEnd
            && segment.renderedEnd > hunk.renderedStart)
        .map((segment) => ({
            start: segment.sourceOffsets
                ? segment.sourceOffsets[Math.max(hunk.renderedStart, segment.renderedStart) - segment.renderedStart]
                : segment.sourceStart + Math.max(hunk.renderedStart, segment.renderedStart) - segment.renderedStart,
            end: segment.sourceOffsets
                ? segment.sourceOffsets[Math.min(hunk.renderedEnd, segment.renderedEnd) - segment.renderedStart]
                : segment.sourceStart + Math.min(hunk.renderedEnd, segment.renderedEnd) - segment.renderedStart,
        }));
    if (!ranges.length && hunkTouchesUnmappedRenderedText(edit.sourceMap, hunk)) {
        const envelope = getUnmappedSourceEnvelope(edit.sourceMap, hunk);
        if (envelope) ranges.push(envelope);
    }
    const insertedText = getInsertedSourceText(edit, hunk.insertedText);

    if (!ranges.length) {
        const sourceBoundary = getSourceBoundary(edit.sourceMap, hunk.renderedStart);
        if (sourceBoundary === null) {
            // Empty/markup-only messages have no visible source segment to
            // anchor against. A pasted source block is the entire replacement
            // in that case; discard only the non-visible placeholder markup
            // (for example an empty <hr>) rather than rejecting the edit.
            if (edit.sourceMap.renderedText === '' && looksLikeSourceMarkup(hunk.insertedText)) {
                return insertedText;
            }
            throw new Error('Could not locate the edit in the source text.');
        }
        return edit.originalSource.slice(0, sourceBoundary) + insertedText + edit.originalSource.slice(sourceBoundary);
    }

    let result = '';
    let sourceCursor = 0;
    let inserted = false;
    for (const range of ranges) {
        result += edit.originalSource.slice(sourceCursor, range.start);
        // A replacement that crosses source sections belongs at its original
        // leading edge, just as a normal editable selection does. Remaining
        // selected text is removed from later sections, while their wrappers
        // are retained until empty-block cleanup removes only those made
        // empty by the edit.
        if (!inserted) {
            result += insertedText;
            inserted = true;
        }
        sourceCursor = range.end;
    }
    return result + edit.originalSource.slice(sourceCursor);
}

const EMPTY_HTML_VOID_TAGS = new Set([
    'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input',
    'link', 'meta', 'param', 'source', 'track', 'wbr',
]);

const VISIBLE_HTML_VOID_TAGS = new Set([
    'canvas', 'embed', 'iframe', 'img', 'object', 'video', 'audio', 'svg',
]);

function isVisuallyEmptySourceText(text) {
    return String(text ?? '')
        .replace(/&(nbsp|#160|#x0*a0);/gi, ' ')
        .replace(/[\u200b-\u200d\ufeff]/g, '')
        .trim() === '';
}

function removeEmptyMarkdownFormatting(source) {
    if (typeof source !== 'string') return source;
    const empty = '(?:\\s|&nbsp;|&#160;|&#x0*a0;|[\\u200b-\\u200d\\ufeff])*';
    const wrappers = [
        new RegExp(`\\*\\*${empty}\\*\\*`, 'gi'),
        new RegExp(`__${empty}__`, 'gi'),
        new RegExp(`~~${empty}~~`, 'gi'),
        new RegExp(`==${empty}==`, 'gi'),
        new RegExp(`\\|\\|${empty}\\|\\|`, 'gi'),
        new RegExp(`\`${empty}\``, 'gi'),
        new RegExp(`(?<!\\*)\\*${empty}\\*(?!\\*)`, 'gi'),
        new RegExp(`(?<!_)_${empty}_(?!_)`, 'gi'),
    ];

    let result = source;
    let previous;
    do {
        previous = result;
        for (const wrapper of wrappers) result = result.replace(wrapper, '');
    } while (result !== previous);
    return result;
}

/**
 * Remove paired HTML elements whose visible contents were completely deleted
 * during a formatted edit. Keep the original source spelling everywhere else
 * instead of round-tripping it through a DOM serializer.
 */
function removeEmptyHtmlBlocks(source) {
    if (typeof source !== 'string' || !source.includes('<')) return source;

    const root = { start: 0, end: source.length, tagName: null, children: [] };
    const stack = [root];
    const tokenPattern = /<!--[\s\S]*?-->|<[^>]*>|[^<]+/g;
    let match;

    while ((match = tokenPattern.exec(source))) {
        const token = match[0];
        if (!token.startsWith('<')) {
            stack.at(-1).children.push({ type: 'text', value: token });
            continue;
        }
        if (token.startsWith('<!--') || /^<!|^<\?/.test(token)) {
            stack.at(-1).children.push({ type: 'comment' });
            continue;
        }

        const closing = /^<\s*\//.test(token);
        const nameMatch = token.match(/^<\s*\/?\s*([A-Za-z][\w:-]*)/);
        if (!nameMatch) {
            stack.at(-1).children.push({ type: 'unknown', visible: true });
            continue;
        }
        const tagName = nameMatch[1].toLowerCase();
        if (closing) {
            const openIndex = stack.length - 1;
            if (openIndex > 0 && stack[openIndex].tagName === tagName) {
                const node = stack.pop();
                node.end = match.index + token.length;
                continue;
            }
            stack.at(-1).children.push({ type: 'unknown', visible: true });
            continue;
        }

        const node = {
            type: 'element',
            tagName,
            start: match.index,
            end: null,
            children: [],
            void: EMPTY_HTML_VOID_TAGS.has(tagName) || /\/\s*>$/.test(token),
        };
        stack.at(-1).children.push(node);
        if (!node.void) stack.push(node);
    }

    // Unclosed elements are not safe to remove: retain their original source.
    for (const node of stack.slice(1)) node.end = null;

    const hasVisibleContent = (node) => {
        if (node.type === 'text') return !isVisuallyEmptySourceText(node.value);
        if (node.type !== 'element') return node.visible === true;
        if (node.tagName === 'script' || node.tagName === 'style') return false;
        if (node.void) return VISIBLE_HTML_VOID_TAGS.has(node.tagName);
        return node.children.some(hasVisibleContent);
    };

    const removals = [];
    const collectEmptyBlocks = (node) => {
        if (node.type !== 'element' || node.end === null) return;
        node.children.forEach(collectEmptyBlocks);
        if (!node.void && !hasVisibleContent(node)) removals.push([node.start, node.end]);
    };
    root.children.forEach(collectEmptyBlocks);
    if (!removals.length) return source;

    // Nested empty elements are covered by their outermost empty block. Only
    // remove that outer interval so source offsets remain valid while applying
    // the removals from right to left.
    const outermostRemovals = removals.filter(([start, end]) => !removals.some(([outerStart, outerEnd]) =>
        (outerStart < start && outerEnd >= end)));
    outermostRemovals.sort((left, right) => right[0] - left[0]);
    let result = source;
    for (const [start, end] of outermostRemovals) result = result.slice(0, start) + result.slice(end);
    return result;
}

/**
 * In FMT+ mode, remove a fully empty GFX block as a whole. Normal FMT keeps
 * its source comments and non-visible support markup intact; this opt-in mode
 * is deliberately more destructive once every visually rendered item is gone.
 */
function removeEmptyGfxBlocks(source) {
    if (typeof source !== 'string' || !/<!--\s*GFX_START\s*-->/i.test(source)) return source;

    return source.replace(/<!--\s*GFX_START\s*-->([\s\S]*?)<!--\s*GFX_END\s*-->/gi, (block, inner) => {
        // Images and other embedded media are visible even without text.
        if (/<(?:canvas|embed|iframe|img|object|video|audio|svg)\b/i.test(inner)) return block;

        // Styles, scripts, comments, markup, and non-breaking spacing do not
        // produce visible message content by themselves.
        const visibleText = inner
            .replace(/<!--[\s\S]*?-->/g, '')
            .replace(/<(?:style|script)\b[^>]*>[\s\S]*?<\/(?:style|script)\s*>/gi, '')
            .replace(/<[^>]*>/g, '')
            .replace(/&nbsp;|&#160;|&#x0*a0;/gi, ' ')
            .trim();
        return visibleText ? block : '';
    });
}

function getFormattingMarks(element) {
    const marks = new Set();
    for (let current = element.parentElement; current; current = current.parentElement) {
        switch (current.tagName?.toLowerCase()) {
            case 'b':
            case 'strong':
                marks.add('strong');
                break;
            case 'i':
            case 'em':
                marks.add('em');
                break;
            case 'u':
                marks.add('underline');
                break;
            case 's':
            case 'del':
            case 'strike':
                marks.add('strike');
                break;
            case 'mark':
                marks.add('mark');
                break;
            case 'code':
                marks.add('code');
                break;
            case 'span': {
                const style = current.getAttribute('style') ?? '';
                const supportedStyles = style.split(';')
                    .map((declaration) => declaration.trim())
                    .filter((declaration) => /^(color|background-color|font-weight|font-style|text-decoration(?:-line)?)\s*:/i.test(declaration))
                    .map((declaration) => declaration.replace(/\s+/g, ' ').toLowerCase())
                    .sort();
                if (supportedStyles.length) marks.add(`style:${supportedStyles.join(';')}`);
                break;
            }
            default:
                break;
        }
    }
    return marks;
}

function collectFormattedText(root) {
    const parts = getEditableRenderedParts(root);
    const text = [];
    const marks = [];
    for (const part of parts) {
        const nodeText = part.text;
        const nodeMarks = part.node ? getFormattingMarks(part.node) : new Set();
        // Keep one mark entry per UTF-16 code unit. The source mapper and
        // string slicing APIs use UTF-16 offsets, while `for...of` would
        // collapse emoji and other astral characters into one entry.
        for (let offset = 0; offset < nodeText.length; offset++) {
            text.push(nodeText[offset]);
            marks.push(new Set(nodeMarks));
        }
    }
    return { text: text.join(''), marks };
}

function formatMarkMarkup(mark, opening) {
    const tags = {
        strong: ['<strong>', '</strong>'],
        em: ['<em>', '</em>'],
        underline: ['<u>', '</u>'],
        strike: ['<s>', '</s>'],
        mark: ['<mark>', '</mark>'],
        code: ['<code>', '</code>'],
    };
    if (tags[mark]) return tags[mark][opening ? 0 : 1];
    if (!mark.startsWith('style:')) return '';

    const style = mark.slice('style:'.length)
        .replaceAll('"', '&quot;')
        .replaceAll('<', '&lt;')
        .replaceAll('>', '&gt;');
    return opening ? `<span style="${style}">` : '</span>';
}

function getAddedFormattingRanges(originalView, currentView) {
    const hunk = getVisibleTextHunk(originalView.text, currentView.text);
    const active = new Map();
    const ranges = [];

    const originalIndexForCurrent = (index) => {
        if (index < hunk.renderedStart) return index;
        if (index >= hunk.renderedStart + hunk.insertedText.length) {
            return hunk.renderedEnd + index - (hunk.renderedStart + hunk.insertedText.length);
        }
        return null;
    };

    const closeMark = (mark, end) => {
        const start = active.get(mark);
        if (start !== undefined) ranges.push({ mark, start, end });
        active.delete(mark);
    };

    for (let index = 0; index <= currentView.text.length; index++) {
        const originalIndex = originalIndexForCurrent(index);
        const currentMarks = index < currentView.text.length ? currentView.marks[index] : new Set();
        const originalMarks = originalIndex === null || originalIndex === undefined
            ? new Set()
            : (originalView.marks[originalIndex] ?? new Set());
        const addedMarks = new Set([...currentMarks].filter((mark) => !originalMarks.has(mark)));

        for (const mark of [...active.keys()]) {
            if (!addedMarks.has(mark)) closeMark(mark, index);
        }
        for (const mark of addedMarks) {
            if (!active.has(mark)) active.set(mark, index);
        }
    }

    return ranges.filter((range) => range.end > range.start && formatMarkMarkup(range.mark, true));
}

function getSourceReplacementInfo(edit, currentRenderedText) {
    const hunk = getVisibleTextHunk(edit.sourceMap.renderedText, currentRenderedText);
    const ranges = edit.sourceMap.segments
        .filter((segment) => segment.renderedStart < hunk.renderedEnd && segment.renderedEnd > hunk.renderedStart)
        .map((segment) => ({
            start: segment.sourceOffsets
                ? segment.sourceOffsets[Math.max(hunk.renderedStart, segment.renderedStart) - segment.renderedStart]
                : segment.sourceStart + Math.max(hunk.renderedStart, segment.renderedStart) - segment.renderedStart,
            end: segment.sourceOffsets
                ? segment.sourceOffsets[Math.min(hunk.renderedEnd, segment.renderedEnd) - segment.renderedStart]
                : segment.sourceStart + Math.min(hunk.renderedEnd, segment.renderedEnd) - segment.renderedStart,
        }));
    const insertedText = getInsertedSourceText(edit, hunk.insertedText);
    const insertionSource = ranges.length
        ? ranges[0].start
        : getSourceBoundary(edit.sourceMap, hunk.renderedStart);
    return { hunk, ranges, insertedText, insertionSource };
}

function mapOriginalSourceBoundaryToEdited(boundary, replacement, preferEnd = false) {
    if (boundary === null || boundary === undefined) return null;
    const { ranges, insertedText, insertionSource } = replacement;
    if (!ranges.length) {
        if (boundary < insertionSource) return boundary;
        if (boundary > insertionSource || preferEnd) return boundary + insertedText.length;
        return boundary;
    }

    let delta = 0;
    let inserted = false;
    for (const range of ranges) {
        if (boundary < range.start) return boundary + delta;
        if (boundary <= range.end) {
            if (!inserted) return insertionSource + (preferEnd ? insertedText.length : 0);
            return range.start + delta;
        }
        if (!inserted) {
            delta += insertedText.length;
            inserted = true;
        }
        delta -= range.end - range.start;
    }
    return boundary + delta;
}

function mapCurrentRenderedBoundaryToEditedSource(edit, currentRenderedText, boundary, replacement, preferEnd = false) {
    const { hunk, insertedText, insertionSource } = replacement;
    const insertedEnd = hunk.renderedStart + hunk.insertedText.length;
    if (boundary > hunk.renderedStart && boundary < insertedEnd) {
        return insertionSource + escapeInsertedText(hunk.insertedText.slice(0, boundary - hunk.renderedStart)).length;
    }

    const originalBoundary = boundary >= insertedEnd
        ? hunk.renderedEnd + boundary - insertedEnd
        : boundary;
    const sourceBoundary = getSourceBoundary(edit.sourceMap, originalBoundary, preferEnd);
    return mapOriginalSourceBoundaryToEdited(sourceBoundary, replacement, preferEnd);
}

function applyFormattingMarkup(source, overlays) {
    const events = new Map();
    for (const overlay of overlays) {
        const opening = formatMarkMarkup(overlay.mark, true);
        const closing = formatMarkMarkup(overlay.mark, false);
        if (!opening || !closing || overlay.end <= overlay.start) continue;
        if (!events.has(overlay.start)) events.set(overlay.start, []);
        if (!events.has(overlay.end)) events.set(overlay.end, []);
        events.get(overlay.start).push({ type: 'open', markup: opening, range: overlay });
        events.get(overlay.end).push({ type: 'close', markup: closing, range: overlay });
    }

    let result = '';
    let cursor = 0;
    for (const position of [...events.keys()].sort((a, b) => a - b)) {
        result += source.slice(cursor, position);
        const positionEvents = events.get(position).sort((a, b) => {
            if (a.type !== b.type) return a.type === 'close' ? -1 : 1;
            return a.type === 'close' ? b.range.start - a.range.start : a.range.end - b.range.end;
        });
        result += positionEvents.map((event) => event.markup).join('');
        cursor = position;
    }
    return result + source.slice(cursor);
}

function applyAddedFormatting(edit, currentRenderedText, source) {
    if (!edit.originalFormattedView || !edit.currentFormattedView) return source;
    const ranges = getAddedFormattingRanges(edit.originalFormattedView, edit.currentFormattedView);
    if (!ranges.length) return source;

    const replacement = getSourceReplacementInfo(edit, currentRenderedText);
    if (replacement.insertionSource === null) return source;
    const overlays = ranges.map((range) => ({
        mark: range.mark,
        start: mapCurrentRenderedBoundaryToEditedSource(edit, currentRenderedText, range.start, replacement),
        end: mapCurrentRenderedBoundaryToEditedSource(edit, currentRenderedText, range.end, replacement, true),
    })).filter((range) => range.start !== null && range.end !== null && range.end > range.start);

    return applyFormattingMarkup(source, overlays);
}

function restoreAttributes(edit) {
    const { messageText, originalContentEditable, originalSpellcheck, originalRole, originalAriaLabel } = edit;
    if (!messageText.isConnected) return;
    if (originalContentEditable === null) messageText.removeAttribute('contenteditable');
    else messageText.setAttribute('contenteditable', originalContentEditable);
    if (originalSpellcheck === null) messageText.removeAttribute('spellcheck');
    else messageText.setAttribute('spellcheck', originalSpellcheck);
    if (originalRole === null) messageText.removeAttribute('role');
    else messageText.setAttribute('role', originalRole);
    if (originalAriaLabel === null) messageText.removeAttribute('aria-label');
    else messageText.setAttribute('aria-label', originalAriaLabel);
}

function removeEditUi(edit, restoreContent) {
    if (!edit) return;
    const { messageElement, messageText, actions, originalHTML } = edit;
    edit.editorListeners?.forEach(([eventName, handler]) => messageText.removeEventListener(eventName, handler));
    if (messageText.isConnected) {
        if (restoreContent) messageText.innerHTML = originalHTML;
        restoreAttributes(edit);
        messageText.classList.remove('stplus-visible-edit-editor');
    }
    restoreRelocatedMessageMenu(messageElement);
    messageElement?.classList.remove(EDITING_CLASS);
    actions?.remove();
}

function insertPlainText(editor, text) {
    const selection = window.getSelection?.();
    if (!selection?.rangeCount || !editor.contains(selection.anchorNode)) return;
    const range = selection.getRangeAt(0);
    range.deleteContents();
    const textNode = document.createTextNode(text.replace(/\r\n?/g, '\n'));
    range.insertNode(textNode);
    range.setStartAfter(textNode);
    range.collapse(true);
    selection.removeAllRanges();
    selection.addRange(range);
}

function bindEditorGuards(edit) {
    const editor = edit.messageText;
    const editorListeners = [];
    const onPaste = (event) => {
        event.preventDefault();
        const pastedText = event.clipboardData?.getData('text/plain') ?? '';
        if (looksLikeSourceMarkup(pastedText)) edit.allowMarkupPaste = true;
        insertPlainText(editor, pastedText);
    };
    const onDrop = (event) => event.preventDefault();
    const onBeforeInput = (event) => {
        if (event.inputType !== 'insertParagraph' && event.inputType !== 'insertLineBreak') return;
        // Keep Enter as a real text newline rather than allowing the browser
        // to create engine-specific DIV/BR markup inside the formatted view.
        // That makes source mapping and formatting overlays use one stable
        // representation across browsers.
        event.preventDefault();
        insertPlainText(editor, '\n');
    };
    // Leave native beforeinput/keyboard formatting enabled. The formatted
    // editor records newly-created marks and maps them back to the original
    // message source when the edit is confirmed.
    [['paste', onPaste], ['drop', onDrop], ['beforeinput', onBeforeInput]].forEach(([eventName, handler]) => {
        editor.addEventListener(eventName, handler);
        editorListeners.push([eventName, handler]);
    });
    edit.editorListeners = editorListeners;
}

function cancelEdit() {
    if (!activeEdit) return;
    const edit = activeEdit;
    activeEdit = null;
    // The DOM snapshot captured when editing began is not authoritative: the
    // native editor can replace it with a textarea, and a chat rerender can
    // change it while the edit is open. Restore from the stored message
    // source instead, so cancelling or moving to another edit can never
    // flatten Markdown formatting.
    const targetIsCurrent = isEditTargetCurrent(edit);
    removeEditUi(edit, false);
    if (targetIsCurrent) rerenderEditedMessage(edit, edit.message);
}

function discardInvalidatedEdit() {
    if (!activeEdit) return;
    const edit = activeEdit;
    activeEdit = null;
    // A native swipe/delete/reorder may already have replaced this message's
    // DOM. Never restore the old HTML in that case: doing so can paint stale
    // content over the message the user just navigated to.
    removeEditUi(edit, false);
}

function isEditTargetCurrent(edit) {
    const message = getChat()[edit?.messageId];
    if (!message || message !== edit.message) return false;
    if (getActiveSwipeIndex(message) !== edit.swipeId) return false;
    const currentSource = edit.sourceKey === 'display_text'
        ? String(message.extra?.display_text ?? '')
        : String(message.mes ?? '');
    return currentSource === edit.originalSource;
}

function getCaretRangeAtPoint(editor, clientX, clientY) {
    const range = document.caretRangeFromPoint?.(clientX, clientY);
    if (range && editor.contains(range.startContainer)) return range;
    const position = document.caretPositionFromPoint?.(clientX, clientY);
    if (position && editor.contains(position.offsetNode)) {
        const fallbackRange = document.createRange();
        fallbackRange.setStart(position.offsetNode, position.offset);
        fallbackRange.collapse(true);
        return fallbackRange;
    }
    return null;
}

function placeCaret(editor, event) {
    const selection = window.getSelection?.();
    if (!selection) return;
    const range = getCaretRangeAtPoint(editor, event.clientX, event.clientY);
    selection.removeAllRanges();
    if (range) {
        selection.addRange(range);
        return;
    }
    const endRange = document.createRange();
    endRange.selectNodeContents(editor);
    endRange.collapse(false);
    selection.addRange(endRange);
}

function createAction(iconClass, title, onClick) {
    const action = document.createElement('button');
    action.type = 'button';
    action.className = `menu_button ${iconClass} interactable stplus-visible-edit-action`;
    action.title = title;
    action.setAttribute('aria-label', title);
    action.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        onClick();
    });
    return action;
}

function updateEditModeToggle(toggle) {
    if (!(toggle instanceof HTMLElement)) return;
    const formatted = isFormattedEditMode();
    const destructive = editMode === 'formatted-destructive';
    toggle.classList.remove('fa-toggle-on', 'fa-toggle-off');
    toggle.textContent = destructive ? 'FMT+' : formatted ? 'FMT' : 'VAN';
    toggle.dataset.mode = editMode;
    toggle.title = destructive
        ? 'Edit mode: Formatted cleanup (click for vanilla)'
        : formatted
            ? 'Edit mode: Formatted (click for formatted cleanup)'
            : 'Edit mode: Vanilla (click for formatted)';
    toggle.setAttribute('aria-label', toggle.title);
    toggle.setAttribute('aria-pressed', String(formatted));
}

function updateEditModeToggles() {
    document.querySelectorAll(`.${EDIT_MODE_TOGGLE_CLASS}`).forEach(updateEditModeToggle);
}

function handleEditModeToggleClick(event) {
    if (!isEnabled()) return;
    const toggle = event.target instanceof Element
        ? event.target.closest(`.${EDIT_MODE_TOGGLE_CLASS}`)
        : null;
    if (!(toggle instanceof HTMLElement)) return;

    // Message controls can survive an extension refresh or a chat rerender.
    // Handle the toggle at the document level as well as on the button itself,
    // so a reused control never loses its mode-switch behavior.
    event.preventDefault();
    event.stopImmediatePropagation();
    setEditMode(nextEditMode());
}

function handleEditModeToggleKeydown(event) {
    if (!isEnabled() || (event.key !== 'Enter' && event.key !== ' ')) return;
    const toggle = event.target instanceof Element
        ? event.target.closest(`.${EDIT_MODE_TOGGLE_CLASS}`)
        : null;
    if (!(toggle instanceof HTMLElement)) return;
    handleEditModeToggleClick(event);
}

function installEditModeToggles() {
    if (!isEnabled()) {
        document.querySelectorAll(`.${EDIT_MODE_TOGGLE_CLASS}`).forEach((toggle) => toggle.remove());
        return;
    }
    document.querySelectorAll('.mes .mes_edit').forEach((nativeEdit) => {
        if (!(nativeEdit instanceof HTMLElement) || nativeEdit.classList.contains(EDIT_MODE_TOGGLE_CLASS)) return;
        if (nativeEdit.nextElementSibling?.classList.contains(EDIT_MODE_TOGGLE_CLASS)) return;
        const toggle = document.createElement('button');
        toggle.type = 'button';
        toggle.className = `mes_button interactable ${EDIT_MODE_TOGGLE_CLASS}`;
        toggle.dataset.stplusOwned = '1';
        const toggleMode = (event) => {
            event.preventDefault();
            event.stopPropagation();
            setEditMode(nextEditMode());
        };
        toggle.addEventListener('click', toggleMode);
        toggle.addEventListener('keydown', (event) => {
            if (event.key === 'Enter' || event.key === ' ') toggleMode(event);
        });
        nativeEdit.after(toggle);
        updateEditModeToggle(toggle);
    });
}

function getNativeEditButton(messageElement) {
    return Array.from(messageElement?.querySelectorAll('.mes_edit') ?? [])
        .find((button) => !button.classList.contains(EDIT_MODE_TOGGLE_CLASS));
}

function isVanillaEditOpen(messageElement, messageText) {
    return messageElement.classList.contains('editing')
        || messageElement.classList.contains('mes_editing')
        || messageText.querySelector('textarea, input, [contenteditable="true"]') instanceof HTMLElement;
}

function discardOtherVanillaEdits(nextMessageElement = null) {
    let discarded = false;
    document.querySelectorAll('.mes').forEach((messageElement) => {
        if (!(messageElement instanceof HTMLElement) || messageElement === nextMessageElement) return;
        const messageText = messageElement.querySelector('.mes_text');
        if (!(messageText instanceof HTMLElement) || !isVanillaEditOpen(messageElement, messageText)) return;
        const actionBlock = messageElement.querySelector('.mes_block') ?? messageElement;
        const cancel = actionBlock.querySelector('.mes_edit_cancel');
        // Use SillyTavern's own cancel action so it restores the original
        // source and clears its editor state. Never confirm a previous edit
        // merely because the user chose to edit a different message.
        if (cancel instanceof HTMLElement) {
            const snapshot = activeVanillaEdit?.messageElement === messageElement
                ? activeVanillaEdit
                : null;
            cancel.click();
            // SillyTavern's vanilla cancel can write the editor's plain-text
            // value back into the live message. Restore the immutable source
            // captured when editing started before rerendering it.
            if (snapshot) {
                restoreVanillaEditSourceAfterNativeCancel(messageElement, snapshot);
            } else {
                const messageId = getMessageId(messageElement);
                const message = messageId === null ? null : getChat()[messageId];
                const currentText = document.querySelector(`.mes[mesid="${messageId}"] .mes_text`);
                if (message && currentText instanceof HTMLElement) {
                    rerenderEditedMessage({ messageId, messageText: currentText }, message);
                }
            }
            discarded = true;
        }
        removeNativeEditActionRow(messageElement);
    });
    if (discarded) scheduleNativeEditActionRelocation();
    return discarded;
}

function openVanillaEdit(messageElement) {
    const nativeEdit = getNativeEditButton(messageElement);
    if (!(nativeEdit instanceof HTMLElement)) return;
    if (activeEdit && activeEdit.messageElement !== messageElement) cancelEdit();
    discardOtherVanillaEdits(messageElement);
    captureVanillaEditSource(messageElement);
    forcingVanillaEdit = true;
    try {
        nativeEdit.click();
    } finally {
        forcingVanillaEdit = false;
    }
    scheduleNativeEditActionRelocation();
}

function getActionInsertionPoint(messageElement) {
    const block = messageElement.querySelector('.mes_block') ?? messageElement;
    // SillyTavern renders reasoning as a top-level child of .mes_block,
    // before .mes_text. Insert the edit row immediately after it so the
    // controls remain below an expanded thinking stream without covering the
    // header or the footer swipe controls.
    const reasoning = Array.from(block.children).find((child) => child.classList.contains('mes_reasoning_details'));
    const header = Array.from(block.children).find((child) => child.classList.contains('ch_name'));
    return { block, after: reasoning ?? header ?? null };
}

function getMessageMenu(messageElement) {
    return Array.from(messageElement.querySelectorAll('.mes_buttons'))
        .find((menu) => !menu.closest(`.${ACTIONS_CLASS}`));
}

function relocateMessageMenu(messageElement, actionRow) {
    if (!(messageElement instanceof HTMLElement) || !(actionRow instanceof HTMLElement)) return;
    const menu = getMessageMenu(messageElement);
    if (!(menu instanceof HTMLElement) || actionRow.contains(menu)) return;

    if (!relocatedMessageMenuParents.has(menu)) {
        relocatedMessageMenuParents.set(menu, {
            parent: menu.parentNode,
            nextSibling: menu.nextSibling,
        });
    }
    menu.classList.add(RELOCATED_MESSAGE_MENU_CLASS);
    actionRow.append(menu);
}

function restoreRelocatedMessageMenu(messageElement) {
    if (!(messageElement instanceof HTMLElement)) return;
    for (const menu of messageElement.querySelectorAll(`.${RELOCATED_MESSAGE_MENU_CLASS}`)) {
        const original = relocatedMessageMenuParents.get(menu);
        if (original?.parent instanceof HTMLElement && original.parent.isConnected) {
            const nextSibling = original.nextSibling?.parentNode === original.parent
                ? original.nextSibling
                : null;
            original.parent.insertBefore(menu, nextSibling);
        }
        menu.classList.remove(RELOCATED_MESSAGE_MENU_CLASS);
        relocatedMessageMenuParents.delete(menu);
    }
}

function removeNativeEditActionRow(messageElement) {
    if (!(messageElement instanceof HTMLElement)) return;

    const actionRow = messageElement.querySelector(`.${NATIVE_ACTIONS_CLASS}`);
    if (!(actionRow instanceof HTMLElement)) return;

    // The native editor reuses the same action container on the next edit.
    // Return the whole relocated group to SillyTavern's original header before
    // removing our row; otherwise its controls can disappear permanently after
    // the first edit in a session.
    for (const nativeActions of actionRow.querySelectorAll(`.mes_edit_buttons.${RELOCATED_NATIVE_ACTIONS_CLASS}`)) {
        const original = nativeEditActionContainerParents.get(nativeActions);
        if (original?.parent instanceof HTMLElement && original.parent.isConnected) {
            const nextSibling = original.nextSibling?.parentNode === original.parent
                ? original.nextSibling
                : null;
            original.parent.insertBefore(nativeActions, nextSibling);
        }
        nativeActions.classList.remove(RELOCATED_NATIVE_ACTIONS_CLASS);
        nativeEditActionContainerParents.delete(nativeActions);
    }

    for (const action of actionRow.querySelectorAll('.mes_edit_done, .mes_edit_cancel')) {
        action.classList.remove('stplus-visible-edit-action');
        nativeEditActionParents.delete(action);
    }

    restoreRelocatedMessageMenu(messageElement);
    actionRow.remove();
}

function relocateNativeEditActions(messageElement) {
    if (!(messageElement instanceof HTMLElement)) return;

    const row = messageElement.querySelector(`.${NATIVE_ACTIONS_CLASS}`);
    const isEditing = messageElement.querySelector('.edit_textarea') instanceof HTMLElement;
    const actionBlock = messageElement.querySelector('.mes_block') ?? messageElement;
    const nativeActions = actionBlock.querySelector('.mes_edit_buttons');
    const nativeEditorVisible = nativeActions instanceof HTMLElement
        && getComputedStyle(nativeActions).display !== 'none';

    // Native SillyTavern removes the textarea when confirm/cancel finishes.
    // Remove our detached row at the same time so it cannot linger after the
    // native editor closes or another message becomes active.
    if (!isEditing && !nativeEditorVisible) {
        removeNativeEditActionRow(messageElement);
        return;
    }

    const confirm = nativeActions?.querySelector('.mes_edit_done');
    const cancel = nativeActions?.querySelector('.mes_edit_cancel');
    if (!(confirm instanceof HTMLElement) && !(cancel instanceof HTMLElement)) return;

    const actionRow = row ?? document.createElement('div');
    if (!row) {
        actionRow.className = `${ACTIONS_CLASS} ${ACTION_HOST_CLASS} ${NATIVE_ACTIONS_CLASS}`;
        actionRow.dataset.stplusOwned = '1';
        actionRow.addEventListener('click', (event) => {
            if (!(event.target instanceof Element) || !event.target.closest('.mes_edit_done, .mes_edit_cancel')) return;
            // Restore the controls before SillyTavern's delegated handler runs.
            // This keeps the native editor's reusable controls attached even if
            // its handler synchronously rebuilds the message.
            removeNativeEditActionRow(messageElement);
            window.setTimeout(() => removeNativeEditActionRow(messageElement), 0);
        }, true);
        const insertionPoint = getActionInsertionPoint(messageElement);
        if (insertionPoint.after) insertionPoint.after.after(actionRow);
        else insertionPoint.block.prepend(actionRow);
    }

    for (const action of [confirm, cancel]) {
        if (!(action instanceof HTMLElement)) continue;
        nativeEditActionParents.set(action, nativeActions);
        action.classList.add('stplus-visible-edit-action');
    }

    if (nativeActions.parentElement !== actionRow) {
        if (!nativeEditActionContainerParents.has(nativeActions)) {
            nativeEditActionContainerParents.set(nativeActions, {
                parent: nativeActions.parentNode,
                nextSibling: nativeActions.nextSibling,
            });
        }
        nativeActions.classList.add(RELOCATED_NATIVE_ACTIONS_CLASS);
        actionRow.append(nativeActions);
    }
    relocateMessageMenu(messageElement, actionRow);
}

function scheduleNativeEditActionRelocation() {
    if (nativeEditRelocationScheduled) return;
    nativeEditRelocationScheduled = true;
    const run = () => {
        nativeEditRelocationScheduled = false;
        const messages = new Set();
        for (const control of document.querySelectorAll('#chat .edit_textarea, #chat .' + NATIVE_ACTIONS_CLASS)) {
            const message = control.closest('.mes');
            if (message) messages.add(message);
        }
        messages.forEach(relocateNativeEditActions);
    };
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(run);
    else window.setTimeout(run, 0);
}

function installNativeEditActionObserver() {
    if (nativeEditObserver || typeof MutationObserver !== 'function') return;
    nativeEditObserver = new MutationObserver(records => {
        if (nativeEditRelocationScheduled) return;
        for (const record of records) {
            if (!record.target.closest?.('#chat')) continue;
            for (const nodes of [record.addedNodes, record.removedNodes]) {
                for (const node of nodes) {
                    if (node.matches?.('.edit_textarea') || node.querySelector?.('.edit_textarea')) {
                        scheduleNativeEditActionRelocation();
                        return;
                    }
                }
            }
        }
    });
    nativeEditObserver.observe(document.getElementById('chat') ?? document.body, { childList: true, subtree: true });
}

function syncMessageSwipe(message, text = message?.mes) {
    if (!Array.isArray(message?.swipes) || message.swipes.length === 0) return;
    const index = getActiveSwipeIndex(message);
    if (typeof text === 'string') message.swipes[index] = text;

    // SillyTavern stores display overrides (translations and other rendered
    // text) in the active swipe's swipe_info metadata. Updating only
    // message.extra.display_text keeps the current DOM correct, but the old
    // override is restored when the chat is reopened or the swipe is loaded.
    if (!Array.isArray(message.swipe_info)) message.swipe_info = [];
    while (message.swipe_info.length <= index) message.swipe_info.push({});
    if (!message.swipe_info[index] || typeof message.swipe_info[index] !== 'object') {
        message.swipe_info[index] = {};
    }
    const displayExtra = typeof structuredClone === 'function'
        ? structuredClone(message.extra ?? {})
        : JSON.parse(JSON.stringify(message.extra ?? {}));
    // Tree identity lives on each native swipe, while display metadata lives
    // on the message. Replacing the whole object drops the node ID; the next
    // tree reconciliation then mistakes this edited swipe for a new reply.
    const existingExtra = message.swipe_info[index].extra;
    message.swipe_info[index].extra = {
        ...(existingExtra && typeof existingExtra === 'object' ? existingExtra : {}),
        ...displayExtra,
    };
}

async function emitMessageEvent(name, messageId) {
    const liveContext = getLiveContext();
    const eventName = liveContext?.eventTypes?.[name] ?? context?.eventTypes?.[name];
    const eventSource = liveContext?.eventSource ?? context?.eventSource;
    if (!eventName || typeof eventSource?.emit !== 'function') return;
    try {
        await eventSource.emit(eventName, messageId);
    } catch (error) {
        console.warn(`[SillyTavernPlus] Could not emit ${name} after visible message edit.`, error);
    }
}

async function saveChat() {
    try {
        const liveContext = getLiveContext();
        if (typeof liveContext?.saveChat === 'function') await liveContext.saveChat();
        else if (typeof liveContext?.saveChatConditional === 'function') await liveContext.saveChatConditional();
        else if (typeof liveContext?.saveMetadata === 'function') await liveContext.saveMetadata();
        else if (typeof liveContext?.saveChatDebounced === 'function') liveContext.saveChatDebounced();
        else throw new Error('SillyTavern did not provide a chat save function.');

        // The native editor may still have a save in flight when this edit is
        // confirmed. The immediate conditional save normally waits for it,
        // but a later native event can update the active swipe metadata after
        // that wait. Queue one final debounced save so the serialized chat
        // reflects the post-event state as well.
        liveContext?.saveMetadataDebounced?.();
        return true;
    } catch (error) {
        console.warn('[SillyTavernPlus] Could not save visible message edit.', error);
        window.toastr?.error?.('The edit was not saved. Check the server connection and try again.');
        return false;
    }
}

function rerenderEditedMessage(edit, message) {
    if (!edit?.messageText?.isConnected) return;
    const liveContext = getLiveContext();

    // Use SillyTavern's own renderer so Markdown entered during a formatted
    // edit (for example *emphasis*) is visible immediately, not only after a
    // chat reload. This also keeps the extension aligned with native message
    // rendering and display_text handling.
    if (typeof liveContext?.updateMessageBlock === 'function') {
        liveContext.updateMessageBlock(edit.messageId, message);
        return;
    }

    // Older SillyTavern builds may expose the formatter without the block
    // helper. Keep those builds functional without flattening the source.
    if (typeof liveContext?.messageFormatting === 'function') {
        const text = message?.extra?.display_text ?? message?.mes ?? '';
        edit.messageText.innerHTML = liveContext.messageFormatting(
            text,
            message?.name,
            message?.is_system,
            message?.is_user,
            edit.messageId,
            {},
            false,
        );
    }
}

async function confirmEdit() {
    const edit = activeEdit;
    if (!edit) return;
    if (!isEditTargetCurrent(edit)) {
        discardInvalidatedEdit();
        window.toastr?.warning?.('The message changed while it was being edited. The unsaved edit was discarded.');
        return;
    }
    const message = edit.message;

    // Keep SillyTavern's original source intact and apply only the visible
    // text delta. Saving messageText.innerHTML would flatten Markdown,
    // discard comments, and cause the next messageFormatting pass to wrap
    // already-rendered quotes a second time.
    let text;
    try {
        text = applyVisibleTextEdit(edit, collectRenderedText(edit.messageText));
        edit.currentFormattedView = collectFormattedText(edit.messageText);
        text = applyAddedFormatting(edit, edit.currentFormattedView.text, text);
        text = removeEmptyMarkdownFormatting(text);
        text = removeEmptyHtmlBlocks(text);
        if (edit.destructiveFormatting) text = removeEmptyGfxBlocks(text);
    } catch (error) {
        console.warn('[SillyTavernPlus] Could not preserve message formatting while saving.', error);
        window.toastr?.warning?.(error.message || 'Could not preserve this formatted edit.');
        return;
    }

    if (edit.sourceKey === 'display_text') {
        message.extra.display_text = text;
        syncMessageSwipe(message);
    } else {
        message.mes = text;
        syncMessageSwipe(message, text);
    }
    // Match SillyTavern's native editor. This tells swipe synchronization and
    // the chat saver that even a greeting-only chat has been modified.
    const liveContext = getLiveContext();
    if (liveContext?.chatMetadata && typeof liveContext.chatMetadata === 'object') {
        liveContext.chatMetadata.tainted = true;
    }
    if (!await saveChat()) return;
    activeEdit = null;
    removeEditUi(edit, false);
    rerenderEditedMessage(edit, message);
    await emitMessageEvent('MESSAGE_EDITED', edit.messageId);
    await emitMessageEvent('MESSAGE_UPDATED', edit.messageId);
}

function beginEdit(messageElement, messageText, event) {
    if (!isEnabled()) return;
    const messageId = getMessageId(messageElement);
    if (messageId === null || !getChat()[messageId]) return;
    const message = getChat()[messageId];
    if (activeEdit) {
        if (activeEdit.messageElement === messageElement) return;
        cancelEdit();
    }
    discardOtherVanillaEdits(messageElement);

    const edit = {
        messageId,
        message,
        swipeId: getActiveSwipeIndex(message),
        messageElement,
        messageText,
        originalHTML: messageText.innerHTML,
        originalSource: Object.prototype.hasOwnProperty.call(message.extra ?? {}, 'display_text')
            ? String(message.extra.display_text ?? '')
            : String(message.mes ?? ''),
        sourceKey: Object.prototype.hasOwnProperty.call(message.extra ?? {}, 'display_text') ? 'display_text' : 'mes',
        destructiveFormatting: editMode === 'formatted-destructive',
        allowMarkupPaste: false,
        originalContentEditable: messageText.getAttribute('contenteditable'),
        originalSpellcheck: messageText.getAttribute('spellcheck'),
        originalRole: messageText.getAttribute('role'),
        originalAriaLabel: messageText.getAttribute('aria-label'),
        actions: null,
        editorListeners: [],
    };
    edit.sourceMap = buildRenderedSourceMap(edit.originalSource, messageText);
    const originalContainer = document.createElement('div');
    originalContainer.innerHTML = edit.originalHTML;
    edit.originalFormattedView = collectFormattedText(originalContainer);
    edit.currentFormattedView = null;
    const confirm = createAction('fa-solid fa-check', 'Confirm', confirmEdit);
    const cancel = createAction('fa-solid fa-xmark', 'Cancel', cancelEdit);
    const actions = document.createElement('div');
    actions.className = `${ACTIONS_CLASS} ${ACTION_HOST_CLASS}`;
    actions.append(confirm, cancel);
    edit.actions = actions;

    messageElement.classList.add(EDITING_CLASS);
    messageText.classList.add('stplus-visible-edit-editor');
    messageText.setAttribute('contenteditable', 'true');
    messageText.setAttribute('spellcheck', 'false');
    messageText.setAttribute('role', 'textbox');
    messageText.setAttribute('aria-label', `Edit message ${messageId + 1}`);
    const insertionPoint = getActionInsertionPoint(messageElement);
    if (insertionPoint.after) insertionPoint.after.after(actions);
    else insertionPoint.block.prepend(actions);
    relocateMessageMenu(messageElement, actions);
    activeEdit = edit;
    bindEditorGuards(edit);

    event.preventDefault();
    event.stopPropagation();
    messageText.focus({ preventScroll: true });
    placeCaret(messageText, event);
}

function handleNativeEditClick(event) {
    if (!isEnabled() || forcingVanillaEdit) return;
    const nativeEdit = event.target instanceof Element ? event.target.closest('.mes_edit') : null;
    if (!(nativeEdit instanceof HTMLElement) || nativeEdit.classList.contains(EDIT_MODE_TOGGLE_CLASS)) return;
    const messageElement = nativeEdit.closest('.mes');
    const messageText = messageElement?.querySelector('.mes_text');
    if (!(messageElement instanceof HTMLElement) || !(messageText instanceof HTMLElement)) return;
    if (!isFormattedEditMode()) {
        if (activeEdit && activeEdit.messageElement !== messageElement) cancelEdit();
        discardOtherVanillaEdits(messageElement);
        captureVanillaEditSource(messageElement);
        // Native editing creates its textarea and action buttons during the
        // click handler. Relocate them on the next frame after creation.
        scheduleNativeEditActionRelocation();
        return;
    }
    event.preventDefault();
    event.stopImmediatePropagation();
    beginEdit(messageElement, messageText, event);
}

function handleDoubleClick(event) {
    if (!isEnabled()) return;
    if (event.target instanceof Element && event.target.closest(`.${ACTIONS_CLASS}`)) return;
    const messageText = event.target instanceof Element ? event.target.closest('.mes .mes_text') : null;
    if (!(messageText instanceof HTMLElement)) return;
    const messageElement = messageText.closest('.mes');
    if (!(messageElement instanceof HTMLElement)) return;
    if (isVanillaEditOpen(messageElement, messageText)) return;
    event.preventDefault();
    event.stopPropagation();
    if (isFormattedEditMode()) {
        beginEdit(messageElement, messageText, event);
    } else {
        // Vanilla mode delegates to SillyTavern so its editor, formatting,
        // and save/cancel behavior remain unchanged.
        openVanillaEdit(messageElement);
    }
}

function bindLifecycleEvents() {
    if (listenersBound) return;
    // Branch jumps replace the rendered chat DOM before SillyTavern's
    // lifecycle notifications are guaranteed to reach third-party modules.
    // Leave edit mode before that replacement so activeEdit never points at
    // a detached message element.
    window.addEventListener('stplus-chat-navigation', cancelEdit);
    window.addEventListener('stplus:branch-rendered', refresh);
    const eventSource = context?.eventSource;
    const eventTypes = context?.eventTypes;
    if (eventSource && eventTypes && typeof eventSource.on === 'function') {
        ['CHAT_CHANGED', 'CHAT_LOADED', 'CHAT_CREATED', 'CHAT_DELETED'].forEach((name) => {
            const eventName = eventTypes[name];
            if (eventName) eventSource.on(eventName, cancelEdit);
        });
        // Native changes can replace a message in place or shift the chat
        // indices. An active formatted editor must never apply its old source
        // map to the new message at the same mesid.
        ['MESSAGE_SWIPED', 'MESSAGE_DELETED', 'MESSAGE_UPDATED', 'MESSAGE_EDITED'].forEach((name) => {
            const eventName = eventTypes[name];
            if (eventName) eventSource.on(eventName, discardInvalidatedEdit);
        });
    }
    listenersBound = true;
}

export function initialize(stContext, stSettings) {
    context = stContext;
    settings = stSettings;
    loadEditMode();
    document.addEventListener('click', handleEditModeToggleClick, true);
    document.addEventListener('keydown', handleEditModeToggleKeydown, true);
    document.addEventListener('click', handleNativeEditClick, true);
    document.addEventListener('dblclick', handleDoubleClick, true);
    installEditModeToggles();
    installNativeEditActionObserver();
    scheduleNativeEditActionRelocation();
    bindLifecycleEvents();
}

export function refresh() {
    if (!isEnabled()) cancelEdit();
    installEditModeToggles();
    scheduleNativeEditActionRelocation();
}
