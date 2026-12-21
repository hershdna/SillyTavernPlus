const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

function loadApi() {
    class FakeElement {}
    const sandbox = vm.createContext({
        HTMLElement: FakeElement,
        document: {},
        window: {},
        getComputedStyle: () => ({}),
        preserveResponsiveMovingUiDimensions(panel, width, height) {
            panel.style.preservedDimensions = `${width}x${height}`;
            return true;
        },
        setPanelViewportPosition(panel, left, top) {
            panel.style.left = `${left}px`;
            panel.style.top = `${top}px`;
        },
    });
    const source = fs.readFileSync(path.join(__dirname, '../modules/movingui-resize.js'), 'utf8')
        .replace(/^import .*movingui-panels.*;\r?\n/gm, "const MOVINGUI_RESIZE_PANEL_SELECTOR = '#shared-window'; const MOVINGUI_RESIZE_EXCLUDED_SELECTOR = '#excluded';\n")
        .replace(/^import .*;\r?\n/gm, '')
        .replace(/^export /gm, '');
    vm.runInContext(source + '\nthis.api = { restoreSavedViewportPosition, didPanelDimensionsChange };', sandbox);
    return { api: sandbox.api, FakeElement };
}

test('shared MovingUI restore corrects post-resize layout drift without changing size', () => {
    const { api, FakeElement } = loadApi();
    const panel = Object.assign(new FakeElement(), {
        id: 'shared-window',
        style: { width: '640px', height: '480px' },
        getBoundingClientRect: () => ({ left: 610, top: 420, width: 640, height: 480 }),
    });
    assert.equal(api.restoreSavedViewportPosition(panel, { left: 240, top: 160 }), true);
    assert.equal(panel.style.left, '240px');
    assert.equal(panel.style.top, '160px');
    assert.equal(panel.style.width, '640px');
    assert.equal(panel.style.height, '480px');
});

test('shared MovingUI restore leaves an anchored panel alone', () => {
    const { api, FakeElement } = loadApi();
    const panel = Object.assign(new FakeElement(), {
        id: 'shared-window',
        style: {},
        getBoundingClientRect: () => ({ left: 240.2, top: 160.2 }),
    });
    assert.equal(api.restoreSavedViewportPosition(panel, { left: 240, top: 160 }), false);
});

test('shared MovingUI restores a user-resized window after a late layout pass', () => {
    const { api, FakeElement } = loadApi();
    const panel = Object.assign(new FakeElement(), {
        id: 'shared-window',
        style: {},
        getBoundingClientRect: () => ({ left: 600, top: 400, width: 982, height: 720 }),
    });

    assert.equal(api.restoreSavedViewportPosition(panel, {
        left: 240,
        top: 160,
        width: 640,
        height: 480,
        stplusMovingUiUserSized: true,
    }), true);
    assert.equal(panel.style.left, '240px');
    assert.equal(panel.style.top, '160px');
    assert.equal(panel.style.width, '640px');
    assert.equal(panel.style.height, '480px');
    assert.equal(panel.style.preservedDimensions, '640x480');
});

test('native MovingUI resize persistence ignores drag gestures that do not change size', () => {
    const { api } = loadApi();
    assert.equal(api.didPanelDimensionsChange(
        { width: 640, height: 480 },
        { width: 640.2, height: 480.2 },
    ), false);
    assert.equal(api.didPanelDimensionsChange(
        { width: 640, height: 480 },
        { width: 640, height: 481 },
    ), true);
});
