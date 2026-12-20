const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function fixture() {
    const characters = [{ data: { extensions: { stplus_character_instructions: 'Card-only instruction.' } } }];
    const writes = [];
    const snapshots = [];
    const renders = [];
    const prompts = [];
    const order = [];
    const manager = {
        serviceSettings: {},
        activeCharacter: { id: 100001 },
        getPromptById: id => prompts.find(prompt => prompt.identifier === id),
        addPrompt: (prompt, identifier) => prompts.push({ ...prompt, identifier }),
        appendPrompt: prompt => order.push({ identifier: prompt.identifier, enabled: false }),
        getPromptOrderForCharacter: () => order,
        isPromptEditAllowed: () => true,
        saveServiceSettings: async () => snapshots.push(prompts.map(prompt => ({ ...prompt }))),
        render: async (...args) => renders.push(args),
        preparePrompt: prompt => ({ ...prompt }),
        getPromptCollection: () => prompts.map(prompt => manager.preparePrompt(prompt)),
    };
    const sandbox = vm.createContext({
        console,
        setTimeout,
        clearTimeout,
        __promptManager: manager,
        __writeExtensionField: async (...args) => writes.push(args),
        window: { SillyTavern: { getContext: () => ({ characterId: 0, characters, setExtensionPrompt: () => {} }) } },
        document: { getElementById: () => null },
        HTMLElement: class {},
        HTMLTextAreaElement: class {},
    });
    const source = fs.readFileSync(path.join(__dirname, '../modules/character-instructions.js'), 'utf8')
        .replace("import { writeExtensionField } from '/scripts/extensions.js';", 'const writeExtensionField = __writeExtensionField;')
        .replace("import { promptManager } from '/scripts/openai.js';", 'const promptManager = __promptManager;')
        .replace(/^export /gm, '');
    vm.runInContext(`${source}\nthis.api = { syncPrompt, getInstructions, getCurrentCharacter, isEnabled };`, sandbox);
    vm.runInContext('context = window.SillyTavern.getContext(); settings = { characterInstructionsEnabled: true };', sandbox);
    return { api: sandbox.api, manager, prompts, order, snapshots, renders, characters, writes };
}

test('Character Instructions mirrors its active card, is read-only in Prompt Manager, and saves only placement', async () => {
    const state = fixture();
    assert.equal(state.api.isEnabled(), true);
    assert.equal(state.api.getCurrentCharacter(), state.characters[0]);
    assert.equal(state.api.getInstructions(), 'Card-only instruction.');
    assert.equal(state.api.syncPrompt(), true);
    const prompt = state.prompts[0];
    assert.equal(prompt.name, 'Character Instructions');
    assert.equal(prompt.content, 'Card-only instruction.');
    assert.equal(prompt.system_prompt, false);
    assert.deepEqual(state.renders, [[]]);
    assert.deepEqual(state.order, [{ identifier: 'stplusCharacterInstructions', enabled: true }]);
    assert.equal(state.manager.isPromptEditAllowed(prompt), false);

    state.characters[0].data.extensions.stplus_character_instructions = 'Current card instruction.';
    prompt.content = '';
    delete prompt.stplusCardBackedInstructions;
    state.manager.getPromptCollection();
    assert.equal(prompt.content, 'Current card instruction.');
    assert.equal(prompt.stplusCardBackedInstructions, true);
    const prepared = state.manager.preparePrompt({ ...prompt, content: 'stale prompt text' });
    assert.equal(prepared.content, 'Current card instruction.');

    prompt.content = 'stale serialized value';
    await state.manager.saveServiceSettings();
    assert.equal(state.snapshots.at(-1)[0].content, '');
    assert.equal(prompt.content, 'Current card instruction.');
    assert.equal(state.writes.length, 0);
});
