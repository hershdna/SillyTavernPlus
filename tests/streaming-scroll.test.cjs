const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

function loadApi() {
    class FakeElement {}
    const chat = new FakeElement();
    const sandbox = vm.createContext({
        console,
        Element: FakeElement,
        HTMLElement: FakeElement,
        document: { getElementById: () => chat },
        window: {
            cancelAnimationFrame: () => {},
            requestAnimationFrame: (callback) => {
                callback();
                return 1;
            },
        },
    });
    const source = fs.readFileSync(path.join(__dirname, '../modules/streaming-scroll.js'), 'utf8')
        .replace(/^export /gm, '');
    vm.runInContext(source + '\nthis.api = { isAtBottom, followChatLayout, setContext: value => { context = value; }, setFollowStream: value => { followStream = value; } };', sandbox);
    return { api: sandbox.api, chat };
}

test('stream following accepts the native five-pixel bottom tolerance', () => {
    const { api, chat } = loadApi();
    chat.scrollHeight = 1000;
    chat.clientHeight = 400;
    chat.scrollTop = 595;

    assert.equal(api.isAtBottom(), true);
    chat.scrollTop = 594;
    assert.equal(api.isAtBottom(), false);
});

test('stream-follow scrolls after the initial send layout has committed', () => {
    const { api } = loadApi();
    let scrolls = 0;
    api.setContext({ scrollChatToBottom: () => scrolls++ });
    api.setFollowStream(true);

    api.followChatLayout();

    assert.equal(scrolls, 1);
});
