const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

function loadApi() {
    class FakeElement {
        constructor() {
            this.listeners = new Map();
        }

        addEventListener(name, handler) {
            const handlers = this.listeners.get(name) ?? [];
            handlers.push(handler);
            this.listeners.set(name, handlers);
        }
    }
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
    vm.runInContext(source + '\nthis.api = { isAtBottom, followChatLayout, rememberBottomBeforeSend, startFollowingStream, followOutgoingMessage, requestStreamFollowing, noteUserScrollIntent, handleChatScroll, bindEvents, setContext: value => { context = value; }, setFollowStream: value => { followStream = value; }, getFollowStream: () => followStream };', sandbox);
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

test('stream-follow directly reaches the bottom without native scroll gating', () => {
    const { api, chat } = loadApi();
    chat.scrollHeight = 1400;
    chat.clientHeight = 400;
    chat.scrollTop = 0;
    api.setFollowStream(true);

    api.followChatLayout();

    assert.equal(chat.scrollTop, 1400);
});

test('a send begun at bottom keeps following after its new layout is inserted', () => {
    const { api, chat } = loadApi();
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
    assert.equal(chat.scrollTop, 1400);
});

test('Enter starts following at outgoing-message render before generation starts', () => {
    const { api, chat } = loadApi();
    chat.scrollHeight = 1000;
    chat.clientHeight = 400;
    chat.scrollTop = 600;
    const target = Object.assign(new (Object.getPrototypeOf(chat).constructor)(), {
        closest: selector => selector.includes('#send_textarea') ? {} : null,
    });

    api.rememberBottomBeforeSend({ type: 'keydown', key: 'Enter', target });
    chat.scrollHeight = 1350;
    api.followOutgoingMessage();

    assert.equal(api.getFollowStream(), true);
    assert.equal(chat.scrollTop, 1350);
});

test('branch generation explicitly starts stream following after a branch jump', () => {
    const { api, chat } = loadApi();
    chat.scrollHeight = 1400;
    chat.clientHeight = 400;
    chat.scrollTop = 250;

    api.requestStreamFollowing({ detail: { force: true } });
    api.startFollowingStream();

    assert.equal(api.getFollowStream(), true);
    assert.equal(chat.scrollTop, 1400);
});

test('swipe-button clicks are not registered as manual scroll intent', () => {
    const { api, chat } = loadApi();
    api.bindEvents();

    // Clicking a control inside #chat must not opt out of following. A wheel
    // or touch move still does, because those are actual scroll gestures.
    assert.equal(chat.listeners.has('pointerdown'), false);
    assert.equal(chat.listeners.has('wheel'), true);
    assert.equal(chat.listeners.has('touchmove'), true);
});

test('a token-free multi-paragraph stream follows every layout update', () => {
    const { api, chat } = loadApi();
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
        assert.equal(chat.scrollTop, scrollHeight);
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
