const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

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
