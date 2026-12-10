const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

function loadApi({ deferFrames = false } = {}) {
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
    const frames = [];
    const sandbox = vm.createContext({
        console,
        Element: FakeElement,
        HTMLElement: FakeElement,
        document: {
            getElementById: () => chat,
            addEventListener: () => {},
        },
        window: {
            cancelAnimationFrame: id => {
                const index = frames.findIndex(frame => frame.id === id);
                if (index >= 0) frames.splice(index, 1);
            },
            requestAnimationFrame: (callback) => {
                const id = frames.length + 1;
                if (deferFrames) {
                    frames.push({ id, callback });
                } else {
                    callback();
                }
                return id;
            },
        },
    });
    const source = fs.readFileSync(path.join(__dirname, '../modules/streaming-scroll.js'), 'utf8')
        .replace(/^export /gm, '');
    vm.runInContext(source + '\nthis.api = { isAtBottom, followChatLayout, rememberBottomBeforeSend, startFollowingStream, followOutgoingMessage, requestStreamFollowing, noteUserScrollIntent, stopFollowingForUserScroll, handleChatScroll, finishFollowingStream, needsStoppedGenerationUiRecovery, isScrollbarPointer, bindEvents, setContext: value => { context = value; }, setFollowStream: value => { followStream = value; }, getFollowStream: () => followStream };', sandbox);
    return { api: sandbox.api, chat, frames };
}

test('only an orphaned stopped-generation latch qualifies for Send recovery', () => {
    const { api } = loadApi();

    assert.equal(api.needsStoppedGenerationUiRecovery(true, false), true);
    assert.equal(api.needsStoppedGenerationUiRecovery(true, true), false);
    assert.equal(api.needsStoppedGenerationUiRecovery(false, false), false);
});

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

test('branch generation follows only when the pre-swipe viewport was at bottom', () => {
    const { api, chat } = loadApi();
    chat.scrollHeight = 1400;
    chat.clientHeight = 400;
    chat.scrollTop = 250;

    api.requestStreamFollowing({ detail: { follow: true } });
    api.startFollowingStream();

    assert.equal(api.getFollowStream(), true);
    assert.equal(chat.scrollTop, 1400);

    chat.scrollTop = 250;
    api.requestStreamFollowing({ detail: { follow: false } });
    api.startFollowingStream();
    assert.equal(api.getFollowStream(), false);
    assert.equal(chat.scrollTop, 250);
});

test('only scrollbar interactions are registered as manual scroll intent', () => {
    const { api, chat } = loadApi();
    chat.offsetWidth = 500;
    chat.clientWidth = 484;
    chat.getBoundingClientRect = () => ({ right: 500, width: 500 });
    api.bindEvents();

    assert.equal(api.isScrollbarPointer({ button: 0, clientX: 499 }), true);
    assert.equal(api.isScrollbarPointer({ button: 0, clientX: 460 }), false);
    // Swipe buttons are ordinary clicks; only the scrollbar track is tracked.
    assert.equal(chat.listeners.has('pointerdown'), true);
    assert.equal(chat.listeners.has('wheel'), true);
    assert.equal(chat.listeners.has('touchmove'), true);
});

test('generation completion never forces a final bottom scroll', () => {
    const { api, chat } = loadApi();
    chat.scrollHeight = 1600;
    chat.clientHeight = 400;
    chat.scrollTop = 700;
    api.setFollowStream(true);

    api.finishFollowingStream();

    assert.equal(api.getFollowStream(), false);
    assert.equal(chat.scrollTop, 700);
});

test('manual scrolling cancels a queued stream-follow frame immediately', () => {
    const { api, chat, frames } = loadApi({ deferFrames: true });
    chat.scrollHeight = 1600;
    chat.clientHeight = 400;
    chat.scrollTop = 1200;
    api.setFollowStream(true);
    api.followChatLayout();
    assert.equal(frames.length, 1);

    api.stopFollowingForUserScroll();
    assert.equal(api.getFollowStream(), false);
    assert.equal(frames.length, 0);
    assert.equal(chat.scrollTop, 1200);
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
