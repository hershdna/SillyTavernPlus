const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

test('tree fallback backs off, wakes on activity and checks once at shutdown', async () => {
    const source = fs.readFileSync(path.join(__dirname, '../modules/branching-chats.js'), 'utf8');
    const timers = new Map();
    const sandbox = {
        window: {
            setTimeout(fn, ms) { timers.set(fn, ms); return fn; },
            clearTimeout(fn) { timers.delete(fn); },
        },
        settings: { branchingChatsEnabled: true }, panel: null,
        chatStateWatcher: null, chatStateWatcherStopTimer: null,
        observedChatState: JSON.stringify(['a', 'a']),
        loadedChatKey: 'a', loadedChatRawKey: 'a', lastChatSignature: 'original',
        getChatKey: () => 'a', getChatIdentity: () => 'a',
        isGenerationInProgress: () => false, getChat: () => sandbox.message,
        message: 'original', matchesChat: (a, b) => a === b,
        syncGraph() { sandbox.lastChatSignature = sandbox.message; },
    };
    vm.runInNewContext(source.match(/const CHAT_STATE_(?:POLL|IDLE)_INTERVAL = \d+;/g).join('\n')
        + source.slice(source.indexOf('function armChatStateWatcher('), source.indexOf('function getObjectIdentityToken('))
        + source.slice(source.indexOf('function startChatStateWatcher('), source.indexOf('function getLiveContext('))
        + 'startChatStateWatcher();', sandbox);
    async function fire(ms) {
        const fn = [...timers.keys()].find(fn => timers.get(fn) === ms);
        assert.ok(fn, 'expected delay ' + ms);
        timers.delete(fn);
        await fn();
    }
    for (const ms of [100, 200, 400, 800, 1600, 2000]) await fire(ms);
    sandbox.armChatStateWatcher();
    assert.equal(timers.size, 2);
    sandbox.message = 'edited';
    await fire(100);
    assert.equal(sandbox.lastChatSignature, 'edited');
    await fire(100);
    sandbox.message = 'late swipe';
    await fire(2500);
    assert.equal(sandbox.lastChatSignature, 'late swipe');
    assert.equal(timers.size, 0);
});

test('swipe rendering cannot retrigger chat reconciliation, including mixed edits', () => {
    const source = fs.readFileSync(path.join(__dirname, '../modules/branching-chats.js'), 'utf8');
    let notify, calls = 0;
    class Element {
        constructor(control) { this.control = control; }
        closest(selector) { return selector === '#chat' || this.control; }
        matches() { return this.control; }
    }
    const sandbox = {
        Element, document: {body:{}}, window: {clearTimeout(){}, setTimeout(){ calls++; }},
        chatDomWatcher:null, chatDomSyncTimer:null, armChatStateWatcher(){},
        MutationObserver:class { constructor(cb){ notify = cb; } observe(){} },
    };
    vm.runInNewContext(source.slice(source.indexOf('function startChatDomWatcher()'), source.indexOf('function startChatStateWatcher()')) + 'startChatDomWatcher()', sandbox);
    const message = new Element(false), control = new Element(true);
    const change = {type:'childList',target:message,addedNodes:[control],removedNodes:[]};
    notify([change, {...change, target:control, addedNodes:[{}]}]);
    assert.equal(calls,0);
    notify([{...change,removedNodes:[message]}]);
    assert.equal(calls,1);
});

function loadApi(scope) {
    class FakeElement {}
    const sandbox = vm.createContext({
        console,
        structuredClone,
        setTimeout,
        clearTimeout,
        HTMLElement: FakeElement,
        window: { setTimeout, clearTimeout },
        document: { getElementById: () => null },
    });
    const source = fs.readFileSync(path.join(__dirname, '../modules/branching-chats.js'), 'utf8')
        .replace(/export\s*\{[\s\S]*?\};\s*$/m, '')
        .replace(/^export /gm, '');
    if (scope === 'nav') {
        return vm.runInContext(source + '\n({ getChatSignature, matchesChat, sharedPrefix, saveCurrentChat, setContext: c => { context = c; } })', sandbox);
    }
    vm.runInContext(source + '\nthis.api = { canStartBranchGeneration, pruneDeletedGraphNodes, reconcileDeletedGraph, getChatNodeIds, getBranchSwipeAction, getStoredNativeSwipeAction, getActiveChatNode, refreshLiveSwipeNode, refreshLiveChatNodes, createJumpReplacementMessage, getLongestAvailablePath, isRepresentableVariant, normalizeLiveSwipeState, reconcileLiveActiveSwipeContent, compactGraph, hydrateGraph, getSidecarName, getTreeLayoutMetrics, ensureNode, ensureTurnRecordNodes, mergeGeneratedSiblingIntoSwipe, beginNativeAutoScrollLock, endNativeAutoScrollLock, shouldDeferBranchScrollUnlock, canInteractWithSwipeControls, generateBranchReply, setContext: value => { context = value; }, setGraph: value => { graph = value; }, setNativeGenerationUiSettling: value => { nativeGenerationUiSettling = value; } };', sandbox);
    return sandbox.api;
}

test('chat snapshot notices inactive edits, swipe deletion and changed selection', () => {
    const api = loadApi('nav');
    const chat = [{ mes:'a', swipes:['a','b'], swipe_id:0 }];
    const snapshot = api.getChatSignature(chat);
    assert.equal(api.matchesChat(chat,snapshot),true);
    chat[0].swipes[1] = 'edited';
    assert.equal(api.matchesChat(chat,snapshot),false);
    chat[0].swipes.pop();
    assert.equal(api.matchesChat(chat,snapshot),false);
    chat[0].swipes.push('b');
    chat[0].swipe_id = 1;
    assert.equal(api.matchesChat(chat,snapshot),false);
});

test('navigation only reuses matching message slots, even with identical swipe text', () => {
    const api = loadApi('nav');
    const chat = [{mes:'a'}, {mes:'b',swipes:['b','b'],swipe_id:1}];
    const path = ['a','b'].map((content,i)=>({id:content,sourceIndex:i,swipeIndex:0,content}));
    assert.equal(api.sharedPrefix(path,chat,['a','b']),1);
    chat[0].mes = 'changed';
    assert.equal(api.sharedPrefix(path,chat,['a','b']),0);
});

test('queued save skips a replaced chat', async () => {
    const api = loadApi('nav');
    let saved = false;
    const ctx = {chat:[{mes:'a'}], getCurrentChatId:()=> 'test', saveChat:()=>{saved=true;}};
    api.setContext(ctx);
    const pending = api.saveCurrentChat(ctx);
    ctx.chat = [{mes:'other'}];
    await pending;
    assert.equal(saved,false);
});

test('temporary native auto-scroll lock restores and persists the prior preference', () => {
    const api = loadApi();
    let saved = 0;
    const power = { auto_scroll_chat_to_bottom: true };
    api.setContext({ powerUserSettings: power, saveSettingsDebounced: () => saved++ });

    assert.equal(api.beginNativeAutoScrollLock(), true);
    assert.equal(power.auto_scroll_chat_to_bottom, false);
    api.endNativeAutoScrollLock();

    assert.equal(power.auto_scroll_chat_to_bottom, true);
    assert.equal(saved, 1);
});

test('tree overview keeps nodes and spacing usable below the prior zoom floor', () => {
    const api = loadApi();
    const metrics = api.getTreeLayoutMetrics(0.15);

    assert.equal(metrics.overview, true);
    assert.equal(Math.round(metrics.nodeSize * 0.15), 22);
    assert.ok(metrics.leafSpacing * 0.15 >= 34);
});

test('branch swipe lock remains active while a generation continues streaming', () => {
    const api = loadApi();

    assert.equal(api.shouldDeferBranchScrollUnlock('generate', true), true);
    assert.equal(api.shouldDeferBranchScrollUnlock('generate', false), false);
    assert.equal(api.shouldDeferBranchScrollUnlock('jump', true), false);
});

test('branching leaves native Send and Stop ownership to SillyTavern', () => {
    const source = fs.readFileSync(path.join(__dirname, '../modules/branching-chats.js'), 'utf8');
    assert.doesNotMatch(source, /activateSendButtons/);
});

test('late Send recovery refreshes previous message controls once and releases the observer', () => {
    const source = fs.readFileSync(path.join(__dirname, '../modules/branching-chats.js'), 'utf8');
    let notify, ready = false, refreshes = 0, disconnects = 0;
    const sandbox = {
        document: { body: {}, getElementById: () => ({}) },
        settings: { branchingChatsEnabled: true }, swipeReadyObserver: null,
        canInteractWithSwipeControls: () => ready,
        scheduleGraphSync: () => refreshes++,
        MutationObserver: class {
            constructor(callback) { notify = callback; }
            observe() {}
            disconnect() { disconnects++; }
        },
    };
    vm.runInNewContext(source.slice(source.indexOf('function stopWaitingForSwipeUi()'), source.indexOf('function scheduleSettledSwipeControlRefresh()')) + 'waitForSwipeUi()', sandbox);
    notify();
    assert.equal(refreshes, 0);
    ready = true;
    notify();
    assert.equal(refreshes, 1);
    assert.equal(disconnects, 1);
    assert.equal(sandbox.swipeReadyObserver, null);
});

test('swipe interaction stays blocked while native Send is settling after generation', () => {
    const api = loadApi();
    assert.equal(api.canInteractWithSwipeControls(), true);

    api.setNativeGenerationUiSettling(true);
    assert.equal(api.canInteractWithSwipeControls(), false);
});

test('a native overswipe reserves the next index before generation starts', () => {
    const api = loadApi();
    const message = { mes: 'second', swipe_id: 2, swipes: ['first', 'second'] };
    let state = 'swiping';
    api.setContext({ chat: [message], swipe: { state: () => state } });
    api.setGraph({ nodes: {} });
    assert.equal(api.canInteractWithSwipeControls(), false);
    assert.equal(api.refreshLiveSwipeNode(0), false);
    assert.equal(message.swipe_id, 2);
    state = 'none';
    assert.equal(api.canInteractWithSwipeControls(), true);
});

test('an out-of-range native swipe index is normalized to its visible variant', () => {
    const api = loadApi();
    const message = { mes: 'third', swipe_id: 4, swipes: ['first', 'second', 'third'] };

    assert.equal(api.normalizeLiveSwipeState(message), true);
    assert.equal(message.swipe_id, 2);
    assert.equal(api.normalizeLiveSwipeState(message), false);
});

test('a confirmed native edit updates its active swipe before tree reconciliation', () => {
    const api = loadApi();
    const message = { mes: 'Edited reply', swipe_id: 0, swipes: ['Original reply', 'Other reply'] };

    assert.equal(api.reconcileLiveActiveSwipeContent(message), true);
    assert.deepEqual(message.swipes, ['Edited reply', 'Other reply']);
    assert.equal(api.reconcileLiveActiveSwipeContent(message), false);
});

test('live swipe slot overrides a stale active-path selection', () => {
    const api = loadApi();
    const parent = node('parent', null, 0, 'Prompt', 'user');
    const first = node('first', 'parent', 1, 'First reply', 'assistant', 0);
    const second = node('second', 'parent', 1, 'Second reply', 'assistant', 1);
    api.setGraph({ nodes: { parent, first, second }, activePath: ['parent', 'second'] });
    api.setContext({ chat: [
        { mes: 'Prompt' },
        { mes: 'First reply', swipe_id: 0, swipes: ['First reply', 'Second reply'] },
    ] });

    assert.equal(api.getActiveChatNode(1).id, 'first');
    const groups = new Map([[JSON.stringify(['parent', 1, 'assistant']), [first, second]]]);
    assert.equal(api.getActiveChatNode(1, undefined, groups).id, 'first');
    groups.get(JSON.stringify(['parent', 1, 'assistant'])).push({ ...first, id: 'duplicate' });
    assert.equal(api.getActiveChatNode(1, undefined, groups).id, 'second');
});

test('a stale embedded swipe ID cannot migrate another variant into its slot', () => {
    const api = loadApi();
    const stale = node('stale', 'parent', 1, 'Third reply', 'assistant', 2);
    const graph = { nodes: { stale }, activePath: [] };
    const message = {
        mes: 'First reply',
        swipe_id: 0,
        swipes: ['First reply', 'Second reply', 'Third reply'],
        swipe_info: [{ extra: { stplus_branch_node_id: 'stale' } }, {}, {}],
    };
    api.setGraph(graph);

    const resolved = api.ensureNode('parent', message, 1, 0, 'First reply', 3);

    assert.notEqual(resolved.id, 'stale');
    assert.equal(graph.nodes.stale.swipeIndex, 2);
    assert.equal(resolved.swipeIndex, 0);
});

function node(id, parentId, sourceIndex, content, role = 'assistant', swipeIndex = 0) {
    return {
        id,
        parentId,
        sourceIndex,
        swipeIndex,
        content,
        role,
        variantCount: 1,
        createdAt: sourceIndex + swipeIndex,
    };
}

test('deleting an active message removes its obsolete descendants but preserves parallel branches', () => {
    const api = loadApi();
    const graph = {
        nodes: {
            a: node('a', null, 0, 'A', 'user'),
            b1: node('b1', 'a', 1, 'B1'),
            b2: node('b2', 'a', 1, 'B2'),
            c1: node('c1', 'b1', 2, 'C1'),
            c1b: node('c1b', 'c1', 3, 'C1 branch'),
            c2: node('c2', 'b2', 2, 'C2'),
        },
        activePath: ['a', 'b1', 'c1'],
    };

    api.pruneDeletedGraphNodes(graph, new Set(['a', 'b1']));

    assert.deepEqual(Object.keys(graph.nodes).sort(), ['a', 'b1', 'b2', 'c2']);
    assert.equal(graph.nodes.b2.parentId, 'a');
    assert.equal(graph.nodes.c2.parentId, 'b2');
    assert.deepEqual(graph.activePath, ['a', 'b1']);
});

test('a later message that survives a normal splice is reparented instead of duplicated', () => {
    const api = loadApi();
    const graph = {
        nodes: {
            a: node('a', null, 0, 'A', 'user'),
            b1: node('b1', 'a', 1, 'B1'),
            b2: node('b2', 'b1', 2, 'B2'),
            b2branch: node('b2branch', 'b1', 2, 'B2 alternate'),
        },
        activePath: ['a', 'b1', 'b2'],
    };

    api.pruneDeletedGraphNodes(graph, new Set(['a', 'b2']));

    assert.deepEqual(Object.keys(graph.nodes).sort(), ['a', 'b2']);
    assert.equal(graph.nodes.b2.parentId, 'a');
    assert.deepEqual(graph.activePath, ['a', 'b2']);
});

test('deleting one native swipe removes only that swipe subtree', () => {
    const api = loadApi();
    const graph = {
        nodes: {
            s0: node('s0', null, 0, 'Greeting 0', 'assistant', 0),
            s1: node('s1', null, 0, 'Greeting 1', 'assistant', 1),
            s1reply: node('s1reply', 's1', 1, 'Reply to greeting 1'),
        },
        activePath: ['s1', 's1reply'],
    };

    const chat = [{
        mes: 'Greeting 0',
        swipes: ['Greeting 0'],
        swipe_id: 0,
        swipe_info: [{ extra: { stplusBranchingNodeId: 's0' } }],
    }];
    api.reconcileDeletedGraph(graph, chat, [{ messageIndex: 0, swipeIndex: 1 }]);

    assert.deepEqual(Object.keys(graph.nodes), ['s0']);
    assert.deepEqual(graph.activePath, []);
});

test('a deleted native swipe cannot be resurrected from its canonical turn record', () => {
    const api = loadApi();
    const graph = {
        nodes: {
            s0: node('s0', null, 0, 'Greeting 0', 'assistant', 0),
            s1: node('s1', null, 0, 'Greeting 1', 'assistant', 1),
        },
        activePath: ['s0'],
        turnRecords: {
            'turn:root|0|assistant': {
                base: {},
                variants: [
                    { id: 's0', text: 'Greeting 0' },
                    { id: 's1', text: 'Greeting 1' },
                ],
            },
        },
    };
    const chat = [{
        mes: 'Greeting 0',
        swipes: ['Greeting 0'],
        swipe_id: 0,
        swipe_info: [{ extra: { stplusBranchingNodeId: 's0' } }],
    }];

    api.reconcileDeletedGraph(graph, chat, [{ messageIndex: 0, swipeIndex: 1 }]);
    api.ensureTurnRecordNodes(graph);

    assert.deepEqual(Object.keys(graph.nodes), ['s0']);
    assert.deepEqual(graph.turnRecords['turn:root|0|assistant'].variants.map((variant) => variant.id), ['s0']);
});

test('a swipe shifted left after middle deletion retains its node ID', () => {
    const api = loadApi();
    const graph = {
        nodes: {
            first: node('first', 'parent', 2, 'First', 'assistant', 0),
            deleted: node('deleted', 'parent', 2, 'Deleted', 'assistant', 1),
            shifted: node('shifted', 'parent', 2, 'Third', 'assistant', 2),
        },
        activePath: ['shifted'],
    };
    api.setGraph(graph);
    const message = {
        mes: 'Third',
        name: 'Bot',
        swipes: ['First', 'Third'],
        swipe_info: [
            { extra: { stplusBranchingNodeId: 'first' } },
            { extra: { stplusBranchingNodeId: 'shifted' } },
        ],
    };

    const result = api.ensureNode('parent', message, 2, 1, 'Third', 2);
    assert.equal(result.id, 'shifted');
    assert.equal(graph.nodes.shifted.swipeIndex, 1);
    assert.equal(Object.keys(graph.nodes).length, 3);
    assert.equal(message.swipe_info[1].extra.stplusBranchingNodeId, 'shifted');
});

test('each tree swipe snapshot retains its own edited display metadata', () => {
    const api = loadApi();
    const graph = { nodes: {}, activePath: [] };
    api.setGraph(graph);
    const message = {
        mes: 'Edited source',
        name: 'Bot',
        swipes: ['Original source', 'Edited source'],
        swipe_id: 1,
        extra: { display_text: 'Edited visible text' },
        swipe_info: [
            { extra: { display_text: 'Original visible text' } },
            { extra: { display_text: 'Edited visible text' } },
        ],
    };

    const original = api.ensureNode(null, message, 1, 0, 'Original source', 2);
    const edited = api.ensureNode(null, message, 1, 1, 'Edited source', 2);

    assert.equal(original.message.extra.display_text, 'Original visible text');
    assert.equal(edited.message.extra.display_text, 'Edited visible text');
});

test('refreshing an existing swipe node replaces its stale source snapshot after a native edit', () => {
    const api = loadApi();
    const graph = {
        nodes: {
            edited: node('edited', 'parent', 2, 'Original reply', 'assistant', 0),
        },
        activePath: ['edited'],
    };
    api.setGraph(graph);
    const message = {
        mes: 'Edited reply',
        name: 'Bot',
        swipes: ['Edited reply', 'Other reply'],
        swipe_id: 0,
        swipe_info: [
            { extra: { stplusBranchingNodeId: 'edited' } },
            { extra: {} },
        ],
    };

    const refreshed = api.ensureNode('parent', message, 2, 0, message.swipes[0], 2);

    assert.equal(refreshed.id, 'edited');
    assert.equal(graph.nodes.edited.content, 'Edited reply');
    assert.equal(graph.nodes.edited.message.mes, 'Edited reply');
    assert.equal(graph.nodes.edited.message.swipes[0], 'Edited reply');
});

test('native swipe navigation refreshes the current node directly from an edited live message', () => {
    const api = loadApi();
    const graph = {
        nodes: {
            edited: node('edited', 'parent', 0, 'Original reply', 'assistant', 0),
        },
        activePath: ['edited'],
    };
    const message = {
        mes: 'Live edited reply',
        name: 'Bot',
        swipes: ['Live edited reply', 'Other reply'],
        swipe_id: 0,
        swipe_info: [{ extra: { stplusBranchingNodeId: 'edited' } }, { extra: {} }],
    };
    api.setGraph(graph);
    api.setContext({ chat: [message] });

    assert.equal(api.refreshLiveSwipeNode(0), true);
    assert.equal(graph.nodes.edited.content, 'Live edited reply');
    assert.equal(graph.nodes.edited.message.mes, 'Live edited reply');
});

test('native endpoint swipe refreshes an edited immediately previous message in the rebuilt path', () => {
    const api = loadApi();
    const graph = {
        nodes: {
            previous: node('previous', 'root', 1, 'Original previous reply', 'assistant', 0),
            endpoint: node('endpoint', 'previous', 2, 'Current endpoint', 'assistant', 0),
        },
        activePath: ['previous', 'endpoint'],
    };
    const previous = {
        mes: 'Edited previous reply',
        name: 'Bot',
        swipes: ['Original previous reply'],
        swipe_id: 0,
        swipe_info: [{ extra: { stplusBranchingNodeId: 'previous' } }],
    };
    const endpoint = {
        mes: 'Current endpoint',
        name: 'Bot',
        extra: { stplusBranchingNodeId: 'endpoint' },
    };
    api.setGraph(graph);
    api.setContext({ chat: [previous, endpoint] });

    api.refreshLiveChatNodes();

    assert.equal(graph.nodes.previous.content, 'Edited previous reply');
    assert.equal(graph.nodes.previous.message.mes, 'Edited previous reply');
    assert.equal(previous.swipes[0], 'Edited previous reply');
    assert.equal(graph.nodes.endpoint.content, 'Current endpoint');
});

test('editing a tree-backed assistant message does not create a native swipe', () => {
    const api = loadApi();
    api.setGraph({
        nodes: {
            existing: node('existing', 'parent', 2, 'Original reply'),
        },
        activePath: ['existing'],
    });
    const message = {
        mes: 'Edited reply',
        name: 'Bot',
        extra: { stplusBranchingNodeId: 'existing' },
    };

    assert.equal(api.mergeGeneratedSiblingIntoSwipe(message, 'parent', 2), false);
    assert.equal(message.mes, 'Edited reply');
    assert.equal(message.swipes, undefined);
});

test('previous-message swipe navigation follows depth sibling rules', () => {
    const api = loadApi();
    const assistant1 = node('assistant-1', 'parent', 2, 'Reply 1', 'assistant', 0);
    const assistant2 = node('assistant-2', 'parent', 2, 'Reply 2', 'assistant', 1);
    const user1 = node('user-1', 'parent', 2, 'Choice 1', 'user', 0);
    const user2 = node('user-2', 'parent', 2, 'Choice 2', 'user', 1);
    const assistants = [assistant1, assistant2];
    const users = [user1, user2];

    assert.equal(api.getBranchSwipeAction(assistant1, assistants, 'right').type, 'jump');
    assert.equal(api.getBranchSwipeAction(assistant1, assistants, 'right').node.id, assistant2.id);
    assert.equal(api.getBranchSwipeAction(assistant2, assistants, 'right').type, 'generate');
    assert.equal(api.getBranchSwipeAction(user2, users, 'right').type, 'jump');
    assert.equal(api.getBranchSwipeAction(user2, users, 'right').node.id, user1.id);
    assert.equal(api.getBranchSwipeAction(user1, users, 'left').type, 'jump');
    assert.equal(api.getBranchSwipeAction(user1, users, 'left').node.id, user2.id);
    assert.equal(api.getBranchSwipeAction(user1, [user1], 'right').type, 'none');
});

test('native endpoint right arrow reuses a stored branch sibling before generating', () => {
    const api = loadApi();
    const first = node('first', 'parent', 2, 'Reply 1', 'assistant', 0);
    const second = node('second', 'parent', 2, 'Reply 2', 'assistant', 1);
    api.setGraph({ nodes: { first, second }, activePath: ['first'] });
    api.setContext({ chat: [{ mes: 'Reply 1', swipe_id: 0, swipes: ['Reply 1'] }] });

    const action = api.getStoredNativeSwipeAction(0, 'right');

    assert.equal(action.node.id, 'first');
    assert.equal(action.action.type, 'jump');
    assert.equal(action.action.node.id, 'second');
});

test('native adjacent swipe arrows remain local before tree reconciliation', () => {
    const api = loadApi();
    const first = node('first', 'parent', 2, 'Reply 1', 'assistant', 0);
    const second = node('second', 'parent', 2, 'Reply 2', 'assistant', 1);
    const third = node('third', 'parent', 2, 'Reply 3', 'assistant', 2);
    api.setGraph({ nodes: { first, second, third }, activePath: ['second'] });
    api.setContext({ chat: [{ mes: 'Reply 2', swipe_id: 1, swipes: ['Reply 1', 'Reply 2', 'Reply 3'] }] });

    assert.equal(api.getStoredNativeSwipeAction(0, 'left'), null);
    assert.equal(api.getStoredNativeSwipeAction(0, 'right'), null);
});

test('jumping left from the last swipe retains later live native swipes', () => {
    const api = loadApi();
    const node = {
        swipeIndex: 1,
        content: 'Second reply',
        message: {
            mes: 'Second reply',
            swipes: ['First reply', 'Second reply'],
            swipe_id: 1,
            swipe_info: [{ extra: {} }, { extra: {} }],
        },
    };
    const liveMessage = {
        mes: 'Third reply',
        swipes: ['First reply', 'Second reply', 'Third reply'],
        swipe_id: 2,
        swipe_info: [{ extra: {} }, { extra: {} }, { extra: {} }],
    };

    const replacement = api.createJumpReplacementMessage(node, liveMessage);

    assert.deepEqual(replacement.swipes, ['First reply', 'Second reply', 'Third reply']);
    assert.equal(replacement.swipe_id, 1);
    assert.equal(replacement.mes, 'Second reply');
});

test('branch reconstruction keeps the selected numeric swipe slot when a legacy variant ID is stale', () => {
    const api = loadApi();
    const turnId = 'turn:parent|2|assistant';
    const node = {
        id: 'second', parentId: 'parent', sourceIndex: 2, swipeIndex: 1,
        role: 'assistant', content: 'Second reply', turnId,
        // Simulates a sidecar from before a deletion/reorder, where this ID
        // still points at slot zero. Arrow navigation must still select slot
        // one, rather than skipping backward.
        variantId: 'first-legacy-id',
    };
    api.setGraph({
        nodes: { second: node },
        activePath: ['second'],
        turnRecords: {
            [turnId]: {
                base: { name: 'Bot' },
                variants: [
                    { id: 'first-legacy-id', text: 'First reply' },
                    { id: 'second-current-id', text: 'Second reply' },
                    { id: 'third-current-id', text: 'Third reply' },
                ],
            },
        },
    });

    const replacement = api.createJumpReplacementMessage(node, null);

    assert.equal(replacement.swipe_id, 1);
    assert.equal(replacement.mes, 'Second reply');
});

test('branch reconstruction restores selected swipe formatting metadata', () => {
    const api = loadApi();
    const turnId = 'turn:root|1|assistant';
    const node = {
        id: 'formatted', parentId: 'root', sourceIndex: 1, swipeIndex: 1,
        role: 'assistant', content: '**Formatted reply**', turnId, variantId: 'formatted',
    };
    const graph = {
        nodes: { formatted: node },
        activePath: ['formatted'],
        turnRecords: {
            [turnId]: {
                base: { name: 'Bot', extra: { display_text: 'stale plain text', preserved: true } },
                variants: [
                    { id: 'plain', text: 'Plain reply', swipeInfo: { extra: { display_text: 'Plain reply' } } },
                    { id: 'formatted', text: '**Formatted reply**', swipeInfo: { extra: { display_text: '<strong>Formatted reply</strong>' } } },
                ],
            },
        },
    };
    api.setGraph(graph);

    const replacement = api.createJumpReplacementMessage(node, null);
    assert.equal(replacement.mes, '**Formatted reply**');
    assert.equal(replacement.extra.display_text, '<strong>Formatted reply</strong>');
    assert.equal(replacement.extra.preserved, true);

    api.hydrateGraph(graph);
    assert.equal(graph.nodes.formatted.message.extra.display_text, '<strong>Formatted reply</strong>');
});

test('jump path follows the longest available continuation from a selected swipe', () => {
    const api = loadApi();
    const root = node('root', null, 0, 'A', 'user');
    const target = node('target', 'root', 1, 'B2', 'assistant', 1);
    const short = node('short', 'target', 2, 'C2', 'user');
    const long = node('long', 'target', 2, 'C2-long', 'user');
    const longest = node('longest', 'long', 3, 'D2', 'assistant');
    const graph = {
        nodes: { root, target, short, long, longest },
        activePath: ['root', 'target', 'short'],
    };

    assert.deepEqual(
        Array.from(api.getLongestAvailablePath(target, graph), (item) => item.id),
        ['root', 'target', 'long', 'longest'],
    );
});

test('a failed API connection cannot strand branch generation state', () => {
    const api = loadApi();

    assert.equal(api.canStartBranchGeneration({ onlineStatus: 'no_connection' }), false);
    assert.equal(api.canStartBranchGeneration({ onlineStatus: 'connected' }), true);
    assert.equal(api.canStartBranchGeneration({}), true);
});

test('branch swipe generation uses regenerate mode and never consumes the compose draft', async () => {
    const api = loadApi();
    const calls = [];
    await api.generateBranchReply({ generate: async type => calls.push(type) });
    assert.deepEqual(calls, ['regenerate']);
});

test('metadata-backed empty native swipes remain navigable without reviving placeholders', () => {
    const api = loadApi();
    const message = {
        swipes: ['', '', 'visible'],
        swipe_info: [
            { send_date: '2026-09-16T00:00:00Z', extra: { reasoning: 'stopped reasoning' } },
            { send_date: '2026-09-16T00:00:00Z', extra: {} },
            { send_date: '2026-09-16T00:00:00Z', extra: {} },
        ],
    };

    assert.equal(api.isRepresentableVariant(message, 0, ''), true);
    assert.equal(api.isRepresentableVariant(message, 1, ''), false);
    assert.equal(api.isRepresentableVariant(message, 2, 'visible'), true);
});

function persistenceFixture() {
    const source = fs.readFileSync(path.join(__dirname, '../modules/branching-chats.js'), 'utf8')
        .replace(/export\s*\{[\s\S]*?\};\s*$/m, '').replace(/^export /gm, '');
    const writes = [], uploads = [], saves = [], timers = new Map();
    const live = {
        chatId: 'a', chatMetadata: { integrity: 'one' },
        chat: [{ mes: 'edited 🌳', swipes: ['edited 🌳', 'other'] }],
        saveChat() { saves.push(structuredClone(live.chatMetadata)); },
    };
    const tree = { nodes: {}, activePath: ['n0'] };
    live.chat[0].swipes.forEach((content, swipeIndex) => {
        const id = 'n' + swipeIndex;
        tree.nodes[id] = { id, parentId: null, role: 'assistant', sourceIndex: 0, swipeIndex, content, message: live.chat[0] };
    });
    const sandbox = {
        live, tree, structuredClone, TextEncoder, btoa, console,
        window: {
            setTimeout(fn, ms) { timers.set(fn, ms); return fn; },
            clearTimeout(fn) { timers.delete(fn); },
            localStorage: { setItem(key, data) { writes.push(data); } },
        },
        fetch: async (_, req) => {
            uploads.push(Buffer.from(JSON.parse(req.body).data, 'base64').toString());
            return { ok: true, json: async () => ({ path: '/user/files/test.json' }) };
        },
    };
    const api = vm.runInNewContext(source + `
        context = live; graph = tree; settings = { branchingChatsEnabled: true };
        getNativeRequestHeaders = async () => ({});
        ({ schedulePersist, writeStoredGraph, done: () => persistQueue, hydrateGraph,
           settle: (notify) => {
               scheduleGraphSync = notify;
               canInteractWithSwipeControls = () => true;
               lastEndpointSnapshot = endpointSnapshot(live.chat);
               scheduleSettledSwipeControlRefresh();
           } })
    `, sandbox);
    const fire = () => {
        for (const fn of [...timers.keys()]) { timers.delete(fn); fn(); }
        return api.done();
    };
    return { api, live, tree, sandbox, writes, uploads, saves, fire };
}

test('sync shares detached swipe lists per turn and keeps node formatting private', () => {
    const f = persistenceFixture();
    const turn = {
        mes: 'first', swipes: ['first', 'second'], swipe_id: 0,
        swipe_info: [{ extra: { display_text: 'one' } }, { extra: { display_text: 'two' } }],
    };
    f.live.chat = [turn, structuredClone(turn)];
    const api = vm.runInContext(`
        graph = createGraph('a');
        loadedChatKey = getChatIdentity();
        render = refreshMessageSwipeControls = notifyTreeUpdated = () => {};
        syncGraph(true);
        ({ graph, syncGraph, createJumpReplacementMessage, flattenForExport })
    `, f.sandbox);
    const nodes = Object.values(api.graph.nodes);
    assert.equal(nodes.length, 4);
    const [first, second, next] = nodes;
    assert.equal(first.message.swipes, second.message.swipes);
    assert.equal(first.message.swipe_info, second.message.swipe_info);
    assert.notEqual(first.message.swipes, next.message.swipes);
    assert.notEqual(first.message.swipe_info, next.message.swipe_info);
    assert.notEqual(first.message.swipes, turn.swipes);
    assert.equal(first.message.swipe_info[1].extra.stplusBranchingNodeId, second.id);
    assert.equal(first.message.extra.display_text, 'one');
    assert.equal(second.message.extra.display_text, 'two');
    const jump = api.createJumpReplacementMessage(second);
    jump.swipes.pop();
    jump.swipe_info[0].extra.display_text = 'changed';
    assert.equal(first.message.swipes.length, 2);
    assert.equal(first.message.swipe_info[0].extra.display_text, 'one');
    turn.mes = 'updated';
    turn.swipe_info[1].extra.display_text = 'new formatting';
    assert.equal(second.message.swipe_info[1].extra.display_text, 'two');
    api.syncGraph(true);
    assert.equal(second.message.swipes[0], 'updated');
    assert.equal(second.message.extra.display_text, 'new formatting');
    assert.equal(api.flattenForExport(first).swipes, undefined);
    const recovered = f.api.hydrateGraph(JSON.parse(f.writes.at(-1)));
    const a = recovered.nodes[first.id].message, b = recovered.nodes[second.id].message;
    assert.equal(a.swipes, b.swipes);
    assert.equal(a.swipe_info, b.swipe_info);
    assert.equal(a.mes, 'updated');
    assert.equal(b.extra.display_text, 'new formatting');
});

test('one recovery write feeds sidecar upload and leaves the compact chat index intact', async () => {
    const f = persistenceFixture();
    f.api.schedulePersist();
    assert.equal(f.writes.length, 1);
    await f.fire();
    assert.deepEqual(f.uploads, f.writes);
    assert.equal(f.writes.length, 1);
    const index = f.saves[0].stplusBranchingChats;
    assert.equal(index.sidecar.path, '/user/files/test.json');
    assert.equal(index.turnRecords, undefined);
    const recovered = f.api.hydrateGraph(JSON.parse(f.writes[0]));
    assert.deepEqual(Array.from(recovered.nodes.n0.message.swipes), ['edited 🌳', 'other']);
    assert.equal(recovered.nodes.n0.message.swipes, recovered.nodes.n1.message.swipes);
});

test('jump before upload uses the new path and a switched chat cannot inherit a pending save', async () => {
    const f = persistenceFixture();
    f.api.schedulePersist();
    f.tree.activePath = ['n1'];
    f.api.writeStoredGraph();
    await f.fire();
    assert.deepEqual(JSON.parse(f.uploads[0]).activePath, ['n1']);
    f.api.schedulePersist();
    f.live.chatMetadata.integrity = 'other';
    await f.fire();
    assert.equal(f.uploads.length, 1);
    assert.equal(f.saves.length, 1);
});

test('quota failure leaves the sidecar and chat save available', async () => {
    const f = persistenceFixture();
    f.sandbox.window.localStorage.setItem = () => { throw Error('quota'); };
    f.api.schedulePersist();
    await f.fire();
    assert.equal(f.uploads.length, 1);
    assert.equal(f.saves.length, 1);
});

test('settlement checks avoid forced rebuilds but catch late reasoning', async () => {
    const f = persistenceFixture();
    const flags = [];
    f.api.settle(force => {
        flags.push(force);
        if (flags.length === 4) f.live.chat[0].extra = { reasoning: 'late' };
    });
    await f.fire();
    assert.deepEqual(flags, [false, false, false, false, true]);
});

test('sidecar compaction stores each swipe set once and removes message snapshots from nodes', () => {
    const api = loadApi();
    const swipes = ['first', 'second', 'third'];
    const swipeInfo = swipes.map((_, index) => ({ extra: { index } }));
    const graph = {
        chatId: 'chat-a',
        chatIntegrity: 'integrity-a',
        nodes: {
            a: {
                id: 'a', parentId: null, sourceIndex: 0, swipeIndex: 0,
                role: 'assistant', content: 'first', name: 'Bot',
                message: { name: 'Bot', swipes, swipe_info: swipeInfo, mes: 'first' },
            },
            b: {
                id: 'b', parentId: null, sourceIndex: 0, swipeIndex: 1,
                role: 'assistant', content: 'second', name: 'Bot',
                message: { name: 'Bot', swipes, swipe_info: swipeInfo, mes: 'second' },
            },
        },
        activePath: ['b'],
    };

    const compact = api.compactGraph(graph);
    assert.equal(compact.nodes.a.message, undefined);
    assert.equal(compact.nodes.b.message, undefined);
    assert.equal(Object.keys(compact.turnRecords).length, 1);
    assert.deepEqual(
        compact.turnRecords['turn:root|0|assistant'].variants.map((variant) => variant.text),
        swipes,
    );
    assert.deepEqual(
        compact.turnRecords['turn:root|0|assistant'].variants.map((variant) => variant.swipeInfo),
        swipeInfo,
    );

    api.hydrateGraph(compact);
    assert.deepEqual(compact.nodes.a.message.swipes, swipes);
    assert.equal(compact.nodes.a.message.mes, 'first');
    assert.equal(compact.nodes.b.message.swipe_id, 1);
    assert.equal(compact.nodes.b.message.mes, 'second');
});

test('schema 4 sidecars retain each dormant branch variant during migration', () => {
    const api = loadApi();
    const graph = {
        messageRecords: {
            'root|1|assistant': {
                base: { name: 'Bot' },
                swipes: ['first legacy reply', 'second legacy reply'],
                swipeInfo: [{ extra: { marker: 1 } }, { extra: { marker: 2 } }],
            },
        },
        nodes: {
            first: { id: 'first', parentId: null, sourceIndex: 1, swipeIndex: 0, role: 'assistant', content: 'first legacy reply' },
            second: { id: 'second', parentId: null, sourceIndex: 1, swipeIndex: 1, role: 'assistant', content: 'second legacy reply' },
        },
        activePath: ['second'],
    };

    api.hydrateGraph(graph);

    assert.equal(graph.nodes.first.message.swipe_id, 0);
    assert.equal(graph.nodes.first.message.mes, 'first legacy reply');
    assert.equal(graph.nodes.second.message.swipe_id, 1);
    assert.equal(graph.nodes.second.message.mes, 'second legacy reply');
});

test('canonical records restore a missing meaningful tree swipe node', () => {
    const api = loadApi();
    const variants = ['one', 'two', 'three', 'four', 'five'];
    const graph = {
        turnRecords: {
            'turn:root|1|assistant': {
                base: { name: 'Bot' },
                variants: variants.map((text, index) => ({ id: `variant-${index}`, text })),
            },
        },
        nodes: Object.fromEntries(variants.slice(0, 3).map((content, swipeIndex) => {
            const id = `variant-${swipeIndex}`;
            return [id, {
                id, parentId: null, sourceIndex: 1, swipeIndex, role: 'assistant',
                content, turnId: 'turn:root|1|assistant', variantId: id,
            }];
        })),
        activePath: ['variant-2'],
    };

    api.hydrateGraph(graph);

    assert.deepEqual(
        Object.values(graph.nodes)
            .filter((node) => node.turnId === 'turn:root|1|assistant')
            .map((node) => node.content)
            .sort(),
        [...variants].sort(),
    );
    assert.equal(graph.nodes['variant-4'].message.swipe_id, 4);
    assert.equal(graph.nodes['variant-4'].message.mes, 'five');
});

test('chat metadata fallback keeps only the compact tree index', () => {
    const api = loadApi();
    const graph = {
        chatId: 'chat-b',
        nodes: {
            a: {
                id: 'a', parentId: null, sourceIndex: 0, swipeIndex: 0,
                role: 'assistant', content: 'reply',
                message: { swipes: ['reply'], mes: 'reply' },
            },
        },
        activePath: ['a'],
    };
    const compact = api.compactGraph(graph, { includeRecords: false });
    assert.equal(compact.messageRecords, undefined);
    assert.equal(compact.nodes.a.message, undefined);
    assert.equal(compact.nodes.a.messageRef, 'root|0|assistant');
});
