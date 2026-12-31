const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

const source = fs.readFileSync(path.join(__dirname, '..', 'modules', 'persona-combination.js'), 'utf8');

test('chat memory survives native persona loading and isolates new and existing chats', async () => {
    const handlers = {};
    const emit = async (type, id) => {
        for (const fn of handlers[type] ?? []) await fn(id);
    };
    const live = {
        chatId: 'old', chatMetadata: {},
        eventTypes: { CHAT_CHANGED: 'open', GROUP_CHAT_CREATED: 'created', PERSONA_CHANGED: 'switch' },
        eventSource: {
            makeFirst(type, fn) { (handlers[type] ??= []).unshift(fn); },
            on(type, fn) { (handlers[type] ??= []).push(fn); },
        },
        saveMetadata() { this.saved = JSON.stringify(this.chatMetadata); },
        setExtensionPrompt(key, text) { this.extra = text; },
    };
    const options = { personaCombinationSelected: ['a', 'b'] };
    const env = {
        live, options, user_avatar: 'a', save() {},
        power_user: { personas: { a: 'A', b: 'B', c: 'C' },
            persona_descriptions: { a: {}, b: { description: 'Extra' }, c: {} } },
        persona_description_positions: { NONE: 9, AT_DEPTH: 1 },
        async setUserAvatar(id) { env.user_avatar = id; await emit('switch', id); },
    };
    live.eventSource.on('open', () => env.setUserAvatar('a'));
    vm.runInNewContext(source.slice(source.indexOf('const PERSONA_LIST_SELECTOR')).replace(/^export /gm, '') +
        '\ncontext = live; settings = options; decoratePersonaList = scheduleRefresh = () => {}; registerLifecycleEvents();', env);
    await emit('open', 'old');
    assert.equal(live.chatMetadata.stplusPersonas, undefined);
    await emit('created');
    await env.stplusChatSaveQueue;
    assert.deepEqual(JSON.parse(live.saved).stplusPersonas, { primary: 'a', additional: ['b'] });
    live.chatId = 'other';
    live.chatMetadata = { stplusPersonas: { primary: 'c', additional: ['missing', 'b'] } };
    await emit('open', 'other');
    assert.equal(env.user_avatar, 'c');
    assert.equal(live.extra, 'Extra');
    await env.setUserAvatar('b');
    await env.stplusChatSaveQueue;
    assert.deepEqual(JSON.parse(live.saved).stplusPersonas, { primary: 'b', additional: ['c', 'missing'] });
    env.saveMemory(null);
    assert.equal(live.chatMetadata.stplusPersonas, undefined);
    options.rememberNewChatPersonas = false;
    await emit('created');
    assert.equal(live.chatMetadata.stplusPersonas, undefined);
});
const combineSource = source.match(/export function combinePersonaDescriptions\([\s\S]*?\n}\n/)[0]
    .replace('export function', 'function');
const orderSource = source.match(/export function orderPersonaIds\([\s\S]*?\n}\n/)[0]
    .replace('export function', 'function');
const { combinePersonaDescriptions, orderPersonaIds } = vm.runInNewContext(
    `${combineSource}${orderSource}; ({ combinePersonaDescriptions, orderPersonaIds })`,
);

test('persona descriptions combine in selection order with real newlines', () => {
    const descriptions = {
        one: { description: 'First persona' },
        two: { description: 'Second persona' },
        empty: { description: '  ' },
    };
    assert.equal(combinePersonaDescriptions(['one', 'empty', 'two'], descriptions), 'First persona\nSecond persona');
});

test('empty persona descriptions do not add blank prompt blocks', () => {
    assert.equal(combinePersonaDescriptions(['missing', 'empty'], {}), '');
});

test('primary persona is moved to the front without disturbing the other selection order', () => {
    assert.deepEqual(Array.from(orderPersonaIds(['one', 'two', 'three'], 'three')), ['three', 'one', 'two']);
    assert.deepEqual(Array.from(orderPersonaIds(['one', 'two'], 'missing')), ['one', 'two']);
});
