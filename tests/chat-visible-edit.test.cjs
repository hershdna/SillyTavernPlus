const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

function loadApi() {
    const sandbox = vm.createContext({ console, structuredClone, window: {}, document: {} });
    const source = fs.readFileSync(path.join(__dirname, '../modules/chat-visible-edit.js'), 'utf8')
        .replace(/^export /gm, '');
    vm.runInContext(source + '\nthis.api = { syncMessageSwipe, applyVisibleTextEdit, applyFormattingMarkup, getAddedFormattingRanges, getSourceBoundary, normalizeMappingText, removeEmptyHtmlBlocks, removeEmptyMarkdownFormatting, removeEmptyGfxBlocks, isEditTargetCurrent, getChat, setContext: value => { context = value; }, setLiveContext: value => { SillyTavern = { getContext: () => value }; } };', sandbox);
    return sandbox.api;
}

test('formatted edits preserve tree identity while updating active-swipe display metadata', () => {
    const api = loadApi();
    const message = {
        mes: 'source text',
        extra: { display_text: 'edited visible text', media: ['kept'] },
        swipes: ['source text'],
        swipe_id: 0,
        swipe_info: [{ extra: { display_text: 'old visible text', stplusBranchingNodeId: 'node-1' } }],
    };

    api.syncMessageSwipe(message);

    assert.equal(message.swipes[0], 'source text');
    assert.deepEqual(JSON.parse(JSON.stringify(message.swipe_info[0].extra)), {
        ...message.extra,
        stplusBranchingNodeId: 'node-1',
    });
    assert.notEqual(message.swipe_info[0].extra, message.extra);
});

test('legacy swipes receive metadata when a display edit is saved', () => {
    const api = loadApi();
    const message = {
        mes: 'source text',
        extra: { display_text: 'edited visible text' },
        swipes: ['source text'],
        swipe_id: 0,
    };

    api.syncMessageSwipe(message);

    assert.deepEqual(JSON.parse(JSON.stringify(message.swipe_info)), [{ extra: { display_text: 'edited visible text' } }]);
});

test('formatted edits reject a changed message at the same chat index', () => {
    const api = loadApi();
    const original = { mes: 'Original', swipe_id: 0, swipes: ['Original'] };
    const replacement = { mes: 'Replacement', swipe_id: 0, swipes: ['Replacement'] };
    api.setContext({ chat: [replacement] });

    assert.equal(api.isEditTargetCurrent({
        messageId: 0,
        message: original,
        swipeId: 0,
        sourceKey: 'mes',
        originalSource: 'Original',
    }), false);
});

test('formatted edits target the current chat after a chat reload or branch jump', () => {
    const api = loadApi();
    const stale = { mes: 'stale' };
    const live = { mes: 'live' };
    api.setContext({ chat: [stale] });
    api.setLiveContext({ chat: [live] });

    assert.equal(api.getChat()[0], live);
});

test('new formatted marks are written as source markup without flattening other text', () => {
    const api = loadApi();
    assert.equal(
        api.applyFormattingMarkup('Before added text after', [
            { mark: 'strong', start: 7, end: 17 },
        ]),
        'Before <strong>added text</strong> after',
    );
});

test('pasted HTML is preserved as source markup during a formatted edit', () => {
    const api = loadApi();
    const edit = {
        originalSource: '<p>STAGE TEST</p>',
        sourceMap: {
            renderedText: 'STAGE TEST',
            complete: true,
            segments: [{
                renderedStart: 0,
                renderedEnd: 10,
                sourceStart: 3,
                sourceEnd: 13,
                sourceOffsets: Array.from({ length: 11 }, (_, index) => index + 3),
            }],
        },
    };
    const pasted = '<!-- GFX_START --><div style="color:red">Formatted</div><!-- GFX_END -->';

    assert.equal(
        api.applyVisibleTextEdit(edit, pasted),
        '<p><!-- GFX_START --><div style="color:red">Formatted</div><!-- GFX_END --></p>',
    );
});

test('pasted HTML can replace an empty markup-only message', () => {
    const api = loadApi();
    const edit = {
        originalSource: '<hr>',
        sourceMap: { renderedText: '', complete: true, segments: [] },
    };
    const pasted = '<div style="color:red">Formatted</div>';

    assert.equal(api.applyVisibleTextEdit(edit, pasted), pasted);
});

test('formatted edits replace selections spanning separate markup sections', () => {
    const api = loadApi();
    const edit = {
        originalSource: '<p>One</p><p>Two</p>',
        sourceMap: {
            renderedText: 'OneTwo',
            complete: true,
            segments: [
                { renderedStart: 0, renderedEnd: 3, sourceStart: 3, sourceEnd: 6, sourceOffsets: [3, 4, 5, 6] },
                { renderedStart: 3, renderedEnd: 6, sourceStart: 13, sourceEnd: 16, sourceOffsets: [13, 14, 15, 16] },
            ],
        },
    };

    assert.equal(
        api.removeEmptyHtmlBlocks(api.applyVisibleTextEdit(edit, 'ONETWO')),
        '<p>ONETWO</p>',
    );
});

test('formatted edits insert newlines into the mapped source text', () => {
    const api = loadApi();
    const edit = {
        originalSource: 'BeforeAfter',
        sourceMap: {
            renderedText: 'BeforeAfter',
            complete: true,
            segments: [{
                renderedStart: 0,
                renderedEnd: 11,
                sourceStart: 0,
                sourceEnd: 11,
                sourceOffsets: Array.from({ length: 12 }, (_, index) => index),
            }],
        },
    };

    assert.equal(api.applyVisibleTextEdit(edit, 'Before\nAfter'), 'Before\nAfter');
});

test('formatted edits remove mapped newlines without merging unrelated source', () => {
    const api = loadApi();
    const edit = {
        originalSource: '<p>Before\nAfter</p>',
        sourceMap: {
            renderedText: 'Before\nAfter',
            complete: true,
            segments: [{
                renderedStart: 0,
                renderedEnd: 12,
                sourceStart: 3,
                sourceEnd: 15,
                sourceOffsets: Array.from({ length: 13 }, (_, index) => index + 3),
            }],
        },
    };

    assert.equal(api.applyVisibleTextEdit(edit, 'BeforeAfter'), '<p>BeforeAfter</p>');
});

test('formatted edits still save mapped text when another rendered node has no source match', () => {
    const api = loadApi();
    const edit = {
        originalSource: '<p>Before</p><p>After</p>',
        sourceMap: {
            renderedText: 'Before•After',
            complete: false,
            segments: [
                { renderedStart: 0, renderedEnd: 6, sourceStart: 3, sourceEnd: 9, sourceOffsets: [3, 4, 5, 6, 7, 8, 9] },
                { renderedStart: 6, renderedEnd: 7, sourceStart: null, sourceEnd: null, sourceOffsets: null },
                { renderedStart: 7, renderedEnd: 12, sourceStart: 16, sourceEnd: 21, sourceOffsets: [16, 17, 18, 19, 20, 21] },
            ],
        },
    };

    assert.equal(api.applyVisibleTextEdit(edit, 'Before•Later'), '<p>Before</p><p>Later</p>');
});

test('formatted edits save details body text across an unmapped disclosure separator', () => {
    const api = loadApi();
    const edit = {
        originalSource: '<details><summary>Title</summary><div>Body</div></details>',
        sourceMap: {
            renderedText: 'Title\nBody',
            complete: false,
            segments: [
                { renderedStart: 0, renderedEnd: 5, sourceStart: 18, sourceEnd: 23, sourceOffsets: [18, 19, 20, 21, 22, 23] },
                { renderedStart: 5, renderedEnd: 6, sourceStart: null, sourceEnd: null, sourceOffsets: null },
                { renderedStart: 6, renderedEnd: 10, sourceStart: 38, sourceEnd: 42, sourceOffsets: [38, 39, 40, 41, 42] },
            ],
        },
    };

    assert.equal(
        api.applyVisibleTextEdit(edit, 'Title\nEdited'),
        '<details><summary>Title</summary><div>Edited</div></details>',
    );
});

test('formatted edits replace renderer-only text between mapped source anchors', () => {
    const api = loadApi();
    const edit = {
        originalSource: '<p>Before</p><p>After</p>',
        sourceMap: {
            renderedText: 'Before•After',
            complete: false,
            segments: [
                { renderedStart: 0, renderedEnd: 6, sourceStart: 3, sourceEnd: 9, sourceOffsets: [3, 4, 5, 6, 7, 8, 9] },
                { renderedStart: 6, renderedEnd: 7, sourceStart: null, sourceEnd: null, sourceOffsets: null },
                { renderedStart: 7, renderedEnd: 12, sourceStart: 16, sourceEnd: 21, sourceOffsets: [16, 17, 18, 19, 20, 21] },
            ],
        },
    };

    assert.equal(api.applyVisibleTextEdit(edit, 'BeforeAfter'), '<p>BeforeAfter</p>');
});

test('HTML entities stay aligned with their visible text during mapping', () => {
    const api = loadApi();
    const mapped = api.normalizeMappingText('&lt;div&gt;');

    assert.equal(mapped.text, '<div>');
    assert.equal(mapped.normalizedToOriginal.at(-1), 11);
    assert.equal(mapped.originalToNormalized[4], 1);
});

test('formatted editor identifies marks that were added to existing visible text', () => {
    const api = loadApi();
    const original = {
        text: 'Keep this text',
        marks: Array.from({ length: 14 }, () => new Set()),
    };
    const current = {
        text: 'Keep this text',
        marks: Array.from({ length: 14 }, (_, index) => index >= 5 ? new Set(['strong']) : new Set()),
    };

    assert.deepEqual(JSON.parse(JSON.stringify(api.getAddedFormattingRanges(original, current))), [
        { mark: 'strong', start: 5, end: 14 },
    ]);
});

test('formatted mark offsets stay aligned after emoji text', () => {
    const api = loadApi();
    const text = 'A 🕯️ B';
    const original = { text, marks: Array.from({ length: text.length }, () => new Set()) };
    const current = {
        text,
        marks: Array.from({ length: text.length }, (_, index) => index >= 6 ? new Set(['strong']) : new Set()),
    };

    assert.deepEqual(JSON.parse(JSON.stringify(api.getAddedFormattingRanges(original, current))), [
        { mark: 'strong', start: 6, end: text.length },
    ]);
});

test('source boundaries prefer the next text segment for formatting starts', () => {
    const api = loadApi();
    const sourceMap = {
        segments: [
            { renderedStart: 0, renderedEnd: 5, sourceStart: 0, sourceEnd: 5 },
            { renderedStart: 5, renderedEnd: 9, sourceStart: 7, sourceEnd: 11 },
        ],
    };

    assert.equal(api.getSourceBoundary(sourceMap, 5), 7);
    assert.equal(api.getSourceBoundary(sourceMap, 5, true), 5);
});

test('formatted deletion removes empty HTML/CSS wrappers', () => {
    const api = loadApi();

    assert.equal(
        api.removeEmptyHtmlBlocks('Before <span style="color: red"><strong></strong></span> after'),
        'Before  after',
    );
    assert.equal(
        api.removeEmptyHtmlBlocks('<div><span style="color: red"><!-- hidden --></span></div>Visible'),
        'Visible',
    );
    assert.equal(
        api.removeEmptyHtmlBlocks('<div>&nbsp;\u200b<style>.card { color: red; }</style></div>'),
        '',
    );
});

test('formatted deletion removes empty Markdown delimiters before HTML cleanup', () => {
    const api = loadApi();

    assert.equal(
        api.removeEmptyMarkdownFormatting('Before **&nbsp;** ~~\u200b~~ ` ` after'),
        'Before    after',
    );
    assert.equal(
        api.removeEmptyHtmlBlocks(`<span>${api.removeEmptyMarkdownFormatting('** **')}</span>`),
        '',
    );
});

test('empty-block cleanup preserves meaningful visible elements and text', () => {
    const api = loadApi();

    assert.equal(
        api.removeEmptyHtmlBlocks('<span style="color: red"><img src="kept.png"></span>'),
        '<span style="color: red"><img src="kept.png"></span>',
    );
    assert.equal(
        api.removeEmptyHtmlBlocks('<span style="color: red">Visible</span>'),
        '<span style="color: red">Visible</span>',
    );
});

test('FMT+ cleanup removes empty GFX blocks but keeps visible text and media', () => {
    const api = loadApi();

    assert.equal(
        api.removeEmptyGfxBlocks(api.removeEmptyHtmlBlocks('<!-- GFX_START --><style>.card { color: red; }</style><div><span></span></div><!-- GFX_END -->')),
        '',
    );
    assert.equal(
        api.removeEmptyGfxBlocks('<!-- GFX_START --><div>Still visible</div><!-- GFX_END -->'),
        '<!-- GFX_START --><div>Still visible</div><!-- GFX_END -->',
    );
    assert.equal(
        api.removeEmptyGfxBlocks('<!-- GFX_START --><div><img src="kept.png"></div><!-- GFX_END -->'),
        '<!-- GFX_START --><div><img src="kept.png"></div><!-- GFX_END -->',
    );
});
