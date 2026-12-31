const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function loadApi() {
    const sandbox = vm.createContext({ console });
    const source = fs.readFileSync(path.join(__dirname, '../modules/character-description-tags.js'), 'utf8')
        .replace(/^import .*?;\r?\n/gm, '')
        .replace(/^export /gm, '');
    vm.runInContext(`${source}\nthis.api = { normalizeTags, findActiveTags, expandAdjacentTags, filterDescriptionByTags, getFilteredDescription, initialize };`, sandbox);
    return sandbox.api;
}

test('compiled ranges follow the current card order and support repeated endpoints', () => {
    const { findActiveTags } = loadApi();
    const a = ['Stage 1', 'Stage 2', 'Stage 3'];
    assert.deepEqual([...findActiveTags('Stage 1-Stage 1-3', a)], a);
    assert.deepEqual([...findActiveTags('Stage 1-3', [a[0], a[2], a[1]])], [a[0], a[2]]);
    assert.deepEqual([...findActiveTags('Stage 1-3', ['Stage 1', 'Rank 2', 'Rank 3'])], ['Stage 1']);
    assert.deepEqual([...findActiveTags('Stage 1+', a)], a);
});

const description = [
    'Permanent character information.',
    '',
    '- Stage 0 [First state.]',
    '',
    '- Stage 1 [Second state.\nStill part of Stage 1.]',
    '',
    '- UserRel 2 [Trusted ally state.]',
].join('\n');

test('defined tags activate from flexible bot text without partial tag matches', () => {
    const api = loadApi();
    const tags = ['Stage 0', 'Stage 1', 'Stage 10', 'UserRel 2'];
    const active = api.findActiveTags('<!-- Day 3, stage 10, USERREL 2 -->', tags);
    assert.deepEqual([...active], ['Stage 10', 'UserRel 2']);
    assert.equal(api.filterDescriptionByTags(description, active, tags), [
        'Permanent character information.',
        '',
        '- UserRel 2 [Trusted ally state.]',
    ].join('\n'));
});

test('bracketed blocks accept the documented flexible label syntax', () => {
    const api = loadApi();
    const tags = ['Stage 1', 'Stage 2', 'Stage 3', 'Stage 4', 'Stage 5'];
    const source = [
        '- **Stage 1**[one]',
        'Stage 2 [two]',
        'Stage 3: [three]',
        '**Stage 4**',
        '[four]',
        'Stage 5',
        '[five]',
    ].join('\n');
    assert.equal(api.getFilteredDescription(source, '[Stage 1][Stage 2][Stage 3][Stage 4][Stage 5]', tags), source);
});

test('range and plus syntax activate the configured inclusive tag range', () => {
    const api = loadApi();
    const tags = ['Stage 0', 'Stage 1', 'Stage 2', 'Stage 3', 'Stage 4', 'Stage 5'];
    assert.deepEqual([...api.findActiveTags('<!-- Stage 0-3 -->', tags)], ['Stage 0', 'Stage 1', 'Stage 2', 'Stage 3']);
    assert.deepEqual([...api.findActiveTags('<!-- Stage 2+ -->', tags)], ['Stage 2', 'Stage 3', 'Stage 4', 'Stage 5']);
    assert.deepEqual([...api.findActiveTags('<!-- Stage 0-Stage 1 -->', tags)], ['Stage 0', 'Stage 1']);
});

test('range labels select a block for any stage in their configured range', () => {
    const api = loadApi();
    const tags = ['Stage 0', 'Stage 1', 'Stage 2', 'Stage 3', 'Stage 4', 'Stage 5', 'Stage 6'];
    const source = [
        '**Stage 2+[(optional)\nLate-stage content with [nested brackets].\n]',
        'Stage 0-1 [Early-stage content.]',
    ].join('\n');
    assert.equal(api.getFilteredDescription(source, '<!-- Stage 1 -->', tags), 'Stage 0-1 [Early-stage content.]');
    assert.equal(api.getFilteredDescription(source, '<!-- Stage 5 -->', tags), '**Stage 2+[(optional)\nLate-stage content with [nested brackets].\n]');
});

test('untagged text and legacy colon-only headers remain unchanged', () => {
    const api = loadApi();
    const source = ['Core.', '- Stage 0: Pruned.', '- Other: Always retained.'].join('\n');
    assert.equal(api.getFilteredDescription(source, '', ['Stage 0']), source);
});

test('plain, list, and Markdown-emphasized bracket labels match case-insensitively', () => {
    const api = loadApi();
    const source = [
        '- Stage 1 [Pruned.]',
        '-**Stage 2**: [Included.]',
        'stage 3 [Also pruned.]',
    ].join('\n');
    assert.equal(api.getFilteredDescription(source, '[Stage 2]', ['Stage 1', 'Stage 2', 'Stage 3']), '-**Stage 2**: [Included.]');
});

test('colon inside bold label markup is recognized', () => {
    const api = loadApi();
    const source = [
        '- **Stage 0:** [Included stage zero.]',
        '- **Stage 1:** [Included stage one.]',
        '- **Stage 5+:** [Pruned late-stage content.]',
    ].join('\n');
    const tags = ['Stage 0', 'Stage 1', 'Stage 2', 'Stage 3', 'Stage 4', 'Stage 5', 'Stage 6'];
    assert.equal(api.getFilteredDescription(source, '<!--[Day 29, Stage 1, UserRel 0]-->', tags), '- **Stage 1:** [Included stage one.]');
});

test('adjacent-tag options include only direct neighbors in the card tag order', () => {
    const api = loadApi();
    const tags = ['Stage 0', 'Stage 1', 'Stage 2', 'Stage 3'];
    const expanded = api.expandAdjacentTags(new Set(['Stage 2']), tags, { includePreceding: true, includeSucceeding: true });
    assert.deepEqual([...expanded], ['Stage 2', 'Stage 1', 'Stage 3']);
    const source = tags.map((tag) => `${tag} [${tag} text.]`).join('\n');
    const result = api.getFilteredDescription(source, '[Stage 2]', tags, { includePreceding: true, includeSucceeding: true });
    assert.equal(result, [
        'Stage 1 [Stage 1 text.]',
        'Stage 2 [Stage 2 text.]',
        'Stage 3 [Stage 3 text.]',
    ].join('\n'));
    assert.doesNotMatch(result, /Stage 0 text/);
    assert.match(result, /Stage 1 text/);
    assert.match(result, /Stage 2 text/);
    assert.match(result, /Stage 3 text/);
});

test('Chat Completion hook uses the serialized preceding assistant message for active tags', () => {
    const api = loadApi();
    const listeners = {};
    api.initialize({
        chat: [
            // Deliberately stale context: the prompt payload must win.
            { is_user: false, mes: '[Stage 0]' },
            { is_user: true, mes: 'Continue without changing the stage.' },
        ],
        characterId: 0,
        characters: [{ data: { extensions: { stplus_character_description_tags: { tags: ['Stage 0', 'Stage 1'] } } } }],
        eventTypes: {
            CHAT_COMPLETION_PROMPT_READY: 'chat-prompt-ready',
            GENERATE_BEFORE_COMBINE_PROMPTS: 'text-prompt-ready',
            WORLD_INFO_ACTIVATED: 'world-info-activated',
        },
        eventSource: { on: (event, callback) => { listeners[event] = callback; } },
    }, {
        characterDescriptionTagFilterEnabled: true,
    });
    const data = {
        chat: [
            { role: 'system', content: 'Other system prompt.' },
            { role: 'system', content: description },
            { role: 'assistant', content: '<!--[Day 163, Stage 1, UserRel 0]-->' },
            { role: 'user', content: 'Continue without changing the stage.' },
        ],
    };
    listeners['chat-prompt-ready'](data);
    assert.equal(data.chat[0].content, 'Other system prompt.');
    assert.match(data.chat[1].content, /Stage 1/);
    assert.doesNotMatch(data.chat[1].content, /Stage 0/);
});

test('triggered World Info is culled using tags from the latest bot message', () => {
    const api = loadApi();
    const listeners = {};
    api.initialize({
        chat: [],
        characterId: 0,
        characters: [{ data: { extensions: { stplus_character_description_tags: { tags: ['Stage 0', 'Stage 1'], useWorldInfo: true } } } }],
        eventTypes: { CHAT_COMPLETION_PROMPT_READY: 'chat-prompt-ready', WORLD_INFO_ACTIVATED: 'world-info-activated' },
        eventSource: { on: (event, callback) => { listeners[event] = callback; } },
    }, { characterDescriptionTagFilterEnabled: true });
    const worldInfo = '<!-- Stage 1 -->\n- Stage 0 [Old lore.]\n- Stage 1 [Active lore.]';
    listeners['world-info-activated']([{ content: worldInfo }]);
    const data = {
        chat: [
            { role: 'system', content: worldInfo },
            { role: 'system', content: description },
            { role: 'assistant', content: '<!-- Stage 1 -->' },
            { role: 'user', content: 'Continue.' },
        ],
    };
    listeners['chat-prompt-ready'](data);
    assert.match(data.chat[0].content, /Stage 1/);
    assert.doesNotMatch(data.chat[0].content, /Stage 0/);
    assert.match(data.chat[1].content, /Stage 1/);
    assert.doesNotMatch(data.chat[1].content, /Stage 0/);
});

test('World Info filtering never rewrites historical replies', () => {
    const api = loadApi();
    const listeners = {};
    api.initialize({
        chat: [],
        characterId: 0,
        characters: [{ data: { extensions: { stplus_character_description_tags: { tags: ['Stage 0', 'Stage 1'], useWorldInfo: true } } } }],
        eventTypes: { CHAT_COMPLETION_PROMPT_READY: 'chat-prompt-ready', WORLD_INFO_ACTIVATED: 'world-info-activated' },
        eventSource: { on: (event, callback) => { listeners[event] = callback; } },
    }, { characterDescriptionTagFilterEnabled: true });
    const worldInfo = '<!-- Stage 1 -->\n- Stage 0 [Old lore.]\n- Stage 1 [Active lore.]';
    const priorReply = 'Prior reply. <!--[Day 37, Stage 1, UserRel 0]-->';
    listeners['world-info-activated']([{ content: worldInfo }]);
    const data = {
        chat: [
            { role: 'system', content: worldInfo },
            { role: 'system', content: description },
            { role: 'assistant', content: priorReply },
            { role: 'user', content: 'Continue.' },
        ],
    };
    listeners['chat-prompt-ready'](data);
    assert.equal(data.chat[2].content, priorReply);
});

test('squashed system prompts filter both the embedded card and World Info', () => {
    const api = loadApi();
    const listeners = {};
    api.initialize({
        chat: [],
        characterId: 0,
        characters: [{ data: { extensions: { stplus_character_description_tags: { tags: ['Stage 0', 'Stage 1'], useWorldInfo: true } } } }],
        eventTypes: { CHAT_COMPLETION_PROMPT_READY: 'chat-prompt-ready', WORLD_INFO_ACTIVATED: 'world-info-activated' },
        eventSource: { on: (event, callback) => { listeners[event] = callback; } },
    }, { characterDescriptionTagFilterEnabled: true });
    const worldInfo = 'Stage 0 [Old lore.]\nStage 1 [Active lore.]';
    listeners['world-info-activated']([{ content: worldInfo }]);
    const data = {
        chat: [
            { role: 'system', content: `Main prompt.\n\n${worldInfo}\n\n${description}` },
            { role: 'assistant', content: '<!-- Stage 1 -->' },
            { role: 'user', content: 'Continue.' },
        ],
    };
    listeners['chat-prompt-ready'](data);
    assert.match(data.chat[0].content, /Main prompt/);
    assert.match(data.chat[0].content, /Active lore/);
    assert.doesNotMatch(data.chat[0].content, /Old lore/);
    assert.match(data.chat[0].content, /Second state/);
    assert.doesNotMatch(data.chat[0].content, /First state/);
});

test('World Info content never activates a tag without it in the latest bot message', () => {
    const api = loadApi();
    const listeners = {};
    api.initialize({
        chat: [],
        characterId: 0,
        characters: [{ data: { extensions: { stplus_character_description_tags: { tags: ['Stage 0', 'Stage 1'], useWorldInfo: true } } } }],
        eventTypes: { CHAT_COMPLETION_PROMPT_READY: 'chat-prompt-ready', WORLD_INFO_ACTIVATED: 'world-info-activated' },
        eventSource: { on: (event, callback) => { listeners[event] = callback; } },
    }, { characterDescriptionTagFilterEnabled: true });
    const worldInfo = '<!-- Stage 1 -->\n- Stage 0 [Old lore.]\n- Stage 1 [Active lore.]';
    listeners['world-info-activated']([{ content: worldInfo }]);
    const data = {
        chat: [
            { role: 'system', content: worldInfo },
            { role: 'system', content: description },
            { role: 'assistant', content: 'No stage marker in this reply.' },
            { role: 'user', content: 'Continue.' },
        ],
    };
    listeners['chat-prompt-ready'](data);
    assert.doesNotMatch(data.chat[0].content, /Active lore/);
    assert.doesNotMatch(data.chat[1].content, /Second state/);
});

test('Text Completion hook filters the outgoing description without changing the card', () => {
    const api = loadApi();
    const listeners = {};
    api.initialize({
        chat: [
            { is_user: false, mes: '<!-- Stage 1 -->' },
            { is_user: true, mes: 'Continue.' },
        ],
        characterId: 0,
        characters: [{ data: { extensions: { stplus_character_description_tags: { tags: ['Stage 0', 'Stage 1'] } } } }],
        eventTypes: { GENERATE_BEFORE_COMBINE_PROMPTS: 'text-prompt-ready' },
        eventSource: { on: (event, callback) => { listeners[event] = callback; } },
    }, {
        characterDescriptionTagFilterEnabled: true,
    });

    const data = { description };
    listeners['text-prompt-ready'](data);
    assert.match(data.description, /Stage 1/);
    assert.doesNotMatch(data.description, /Stage 0/);
    assert.equal(description.includes('Stage 0'), true);
});
