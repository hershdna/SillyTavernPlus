const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

test('unchanged lorebook controls do not trigger another World Info redraw', () => {
    const source = fs.readFileSync(path.join(__dirname, '../modules/chat-lorebooks.js'), 'utf8');
    class HTMLElement {}
    class HTMLSelectElement extends HTMLElement {}
    const select = new HTMLSelectElement(), status = new HTMLElement(), panel = new HTMLElement();
    const names = ['First', 'Second'];
    const selected = ['Second'];
    let writes = 0;
    select.options = [];
    select.replaceChildren = (...options) => { writes++; select.options = options; };
    panel.querySelector = selector => selector.endsWith('select') ? select : status;
    for (const [element, key, initial] of [[panel, 'hidden', false], [status, 'textContent', '']]) {
        let value = initial;
        Object.defineProperty(element, key, { get: () => value, set(next) { writes++; value = next; } });
    }
    const refresh = vm.runInNewContext(source.slice(source.indexOf('function refreshControl()'), source.indexOf('async function appendSelectedChatLore')) + 'refreshControl', {
        HTMLElement, HTMLSelectElement, mountControl: () => panel, isEnabled: () => true,
        selectedBooks: () => selected, world_names: names, document: {},
        Option: class { constructor(_, value, __, checked) { this.value = value; this.selected = checked; } },
    });
    refresh();
    const first = select.options[0];
    writes = 0;
    refresh();
    assert.equal(writes, 0);
    selected[0] = 'First';
    refresh();
    assert.equal(select.options[0], first);
    assert.equal(first.selected, true);
    assert.equal(select.options[1].selected, false);
    names.push('Third');
    refresh();
    assert.equal(select.options.length, 3);
});

function fixture(selected = []) {
    const loads = [];
    const metadata = { stplusChatLorebooks: selected };
    const source = fs.readFileSync(path.join(__dirname, '../modules/chat-lorebooks.js'), 'utf8')
        .replace("import { loadWorldInfo, world_names } from '/scripts/world-info.js';", 'const loadWorldInfo = __loadWorldInfo; const world_names = __worldNames;')
        .replace(/^export /gm, '');
    const sandbox = vm.createContext({
        __worldNames: ['Character', 'Global', 'Chat A', 'Chat B'],
        __loadWorldInfo: async (name) => {
            loads.push(name);
            return { entries: { 7: { content: `${name} entry` } } };
        },
        window: { SillyTavern: { getContext: () => ({ chatMetadata: metadata }) } },
        document: {},
        HTMLElement: class {},
        HTMLSelectElement: class {},
        Option: class {},
    });
    vm.runInContext(`${source}\nthis.api = { appendSelectedChatLore, normalizeBooks }; settings = { chatLorebooksEnabled: true };`, sandbox);
    return { api: sandbox.api, loads, metadata };
}

test('chat lorebooks leave native World Info untouched when nothing is selected', async () => {
    const state = fixture([]);
    const payload = { globalLore: [{ world: 'Global' }], characterLore: [{ world: 'Character' }], chatLore: [], personaLore: [] };
    await state.api.appendSelectedChatLore(payload);
    assert.deepEqual(state.loads, []);
    assert.deepEqual(payload.chatLore, []);
});

test('chat lorebooks append selected books once and preserve native sources', async () => {
    const state = fixture(['Global', 'Chat A', 'Chat B', 'Chat A', 'Missing']);
    const payload = { globalLore: [{ world: 'Global', content: 'native global' }], characterLore: [{ world: 'Character', content: 'native character' }], chatLore: [], personaLore: [] };
    await state.api.appendSelectedChatLore(payload);
    assert.deepEqual(state.loads, ['Chat A', 'Chat B']);
    assert.deepEqual(payload.globalLore, [{ world: 'Global', content: 'native global' }]);
    assert.deepEqual(payload.characterLore, [{ world: 'Character', content: 'native character' }]);
    assert.deepEqual(payload.chatLore.map((entry) => [entry.world, entry.uid, entry.content]), [['Chat A', '7', 'Chat A entry'], ['Chat B', '7', 'Chat B entry']]);
});
