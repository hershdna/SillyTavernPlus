const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

function setup() {
    const source = fs.readFileSync(path.join(__dirname, '../modules/movingui-layout.js'), 'utf8').replaceAll('export function', 'function');
    const window = new EventTarget(), document = new EventTarget();
    const hooks = {};
    window.jQuery = { event: { special: { resize: hooks } } };
    const api = vm.runInNewContext(source + '\n({initialize,refresh})', {
        window, document, structuredClone, setTimeout, clearTimeout, AbortController,
    });
    const preset = { panel: { left: 120, width: 800 } };
    const power = { movingUI: true, movingUIState: preset };
    const settings = {};
    const handlers = {};
    api.initialize({ powerUserSettings: power, eventTypes: { MOVABLE_PANELS_RESET: 'reset', SETTINGS_UPDATED: 'saved' },
        eventSource: { on(name, handler) { handlers[name] = handler; } } }, settings);
    const resize = () => {
        const event = new Event('resize');
        if (hooks.preDispatch?.call(window, event) === false) return;
        window.dispatchEvent(event);
        hooks.postDispatch?.call(window, event);
    };
    return { window, power, preset, settings, api, resize, handlers };
}

test('viewport scaling is temporary, manual changes survive, disabling restores native writes', async () => {
    const { window, power, preset, settings, api, resize } = setup();
    const widths = [], saved = [];
    window.addEventListener('resize', () => {
        widths.push(power.movingUIState.panel.width /= 2);
        saved.push(JSON.parse(JSON.stringify(power)).movingUIState.panel.width);
    });
    const settle = () => new Promise(resolve => setTimeout(resolve, 5));
    resize(); await settle();
    resize(); await settle();
    assert.deepEqual(widths, [400, 200]);
    assert.deepEqual(saved, [800, 800]);
    power.movingUIState.panel.width = 640;
    resize(); await settle();
    assert.equal(widths[2], 320);
    assert.equal(power.movingUIState.panel.width, 640);
    assert.equal(preset.panel.width, 800);
    settings.movingUiProtectLayout = false;
    api.refresh();
    resize();
    assert.equal(power.movingUIState.panel.width, 320);
});

test('a preset replacing the working state during resize wins and remains independent', async () => {
    const { window, power, handlers, resize } = setup();
    const next = { panel: { left: 45 } };
    window.addEventListener('resize', () => {
        handlers.reset();
        power.movingUIState = next;
    });
    resize();
    await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(power.movingUIState.panel.left, 45);
    power.movingUIState.panel.left = 123;
    assert.equal(next.panel.left, 45);
});
