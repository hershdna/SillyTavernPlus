const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

function loadApi() {
    class FakeElement {}
    const sandbox = vm.createContext({
        console,
        HTMLElement: FakeElement,
        Element: FakeElement,
        document: {},
        window: {},
        getComputedStyle: () => ({ position: 'fixed' }),
    });
    const source = fs.readFileSync(path.join(__dirname, '../modules/movingui-drag.js'), 'utf8')
        .replace(/^import .*movingui-panels.*;\r?\n/gm, "const MOVINGUI_DRAG_PANEL_SELECTOR = '.stplus-settings-window'; const MOVINGUI_SAVED_STATE_PANEL_SELECTOR = '.stplus-settings-window';\n")
        .replace(/^import .*;\r?\n/gm, '')
        .replace(/^export /gm, '');
    vm.runInContext(source + '\nthis.api = { getContainingBlockPosition, setPanelViewportPosition, preserveResponsiveMovingUiDimensions };', sandbox);
    return { api: sandbox.api, FakeElement };
}

test('fixed panels inside a transformed MovingUI container keep viewport position', () => {
    const { api, FakeElement } = loadApi();
    const container = Object.assign(new FakeElement(), {
        clientLeft: 2,
        clientTop: 3,
        scrollLeft: 11,
        scrollTop: 13,
        getBoundingClientRect: () => ({ left: 100, top: 200 }),
    });
    const panel = Object.assign(new FakeElement(), {
        offsetParent: container,
        style: {},
    });

    const position = api.getContainingBlockPosition(panel, 460, 590);
    assert.equal(position.left, 369);
    assert.equal(position.top, 400);
    api.setPanelViewportPosition(panel, 460, 590);
    assert.equal(panel.style.left, '369px');
    assert.equal(panel.style.top, '400px');
});

test('fixed panels without a transformed containing block retain viewport pixels', () => {
    const { api, FakeElement } = loadApi();
    const panel = Object.assign(new FakeElement(), { offsetParent: null, style: {} });

    api.setPanelViewportPosition(panel, 460, 590);

    assert.equal(panel.style.left, '460px');
    assert.equal(panel.style.top, '590px');
});

test('user-resized MovingUI panels retain responsive geometry variables', () => {
    const { api, FakeElement } = loadApi();
    const properties = {};
    const panel = Object.assign(new FakeElement(), {
        dataset: {},
        style: {
            setProperty(name, value) { properties[name] = value; },
        },
    });

    assert.equal(api.preserveResponsiveMovingUiDimensions(panel, 640.4, 480.6), true);
    assert.equal(panel.dataset.stplusMovingUiUserSized, '1');
    assert.equal(properties['--stplus-movingui-width'], '640px');
    assert.equal(properties['--stplus-movingui-height'], '481px');
});
