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
        document: {
            getElementById: () => chat,
            addEventListener: () => {},
        },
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
    vm.runInContext(source + '\nthis.api = { isAtBottom, followChatLayout, rememberBottomBeforeSend, startFollowingStream, requestStreamFollowing, noteUserScrollIntent, handleChatScroll, setContext: value => { context = value; }, setFollowStream: value => { followStream = value; }, getFollowStream: () => followStream };', sandbox);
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

test('a send begun at bottom keeps following after its new layout is inserted', () => {
    const { api, chat } = loadApi();
    let scrolls = 0;
    api.setContext({ scrollChatToBottom: () => scrolls++ });
    chat.scrollHeight = 1200;
    chat.clientHeight = 400;
    chat.scrollTop = 800;

    api.rememberBottomBeforeSend({
        type: 'pointerdown',
        target: Object.assign(new (Object.getPrototypeOf(chat).constructor)(), {
            closest: selector => selector.includes('#send_but') ? {} : null,
        }),
    });
    chat.scrollHeight = 1400;
    assert.equal(api.isAtBottom(), false);

    api.startFollowingStream();

    assert.equal(api.getFollowStream(), true);
    assert.equal(scrolls, 1);
});

test('branch generation explicitly starts stream following after a branch jump', () => {
    const { api, chat } = loadApi();
    let scrolls = 0;
    api.setContext({ scrollChatToBottom: () => scrolls++ });
    chat.scrollHeight = 1400;
    chat.clientHeight = 400;
    chat.scrollTop = 250;

    api.requestStreamFollowing({ detail: { force: true } });
    api.startFollowingStream();

    assert.equal(api.getFollowStream(), true);
    // The explicit request anchors immediately, then generation startup
    // follows again after the initial streaming layout is committed.
    assert.equal(scrolls, 2);
});

test('a token-free multi-paragraph stream follows every layout update', () => {
    const { api, chat } = loadApi();
    api.setContext({
        scrollChatToBottom: () => {
            chat.scrollTop = chat.scrollHeight - chat.clientHeight;
        },
    });
    chat.clientHeight = 400;
    chat.scrollHeight = 1000;
    chat.scrollTop = 600;
    api.setFollowStream(true);

    // Each paragraph expands the streaming message. Simulate the late scroll
    // event that used to be mistaken for manual scrolling before the pending
    // follow callback got the chat back to the bottom.
    for (const scrollHeight of [1350, 1760, 2210]) {
        chat.scrollHeight = scrollHeight;
        api.handleChatScroll();
        api.followChatLayout();
        assert.equal(api.getFollowStream(), true);
        assert.equal(chat.scrollTop, scrollHeight - chat.clientHeight);
    }
});

test('a real user scroll gesture still opts out of stream following', () => {
    const { api, chat } = loadApi();
    chat.scrollHeight = 1600;
    chat.clientHeight = 400;
    chat.scrollTop = 800;
    api.setFollowStream(true);

    api.noteUserScrollIntent();
    api.handleChatScroll();

    assert.equal(api.getFollowStream(), false);
});
