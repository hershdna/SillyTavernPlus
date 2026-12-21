const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

test('lifecycle scope disposes owned listeners, observers, and timers once', () => {
    const removed = [];
    const cleared = [];
    let observer = null;
    class FakeObserver {
        constructor() { observer = this; }
        observe() { this.observed = true; }
        disconnect() { this.disconnected = (this.disconnected || 0) + 1; }
    }
    const sandbox = vm.createContext({
        MutationObserver: FakeObserver,
        window: {
            setTimeout: () => 7,
            clearTimeout: timer => cleared.push(timer),
            setInterval: () => 8,
            clearInterval: timer => cleared.push(timer),
        },
    });
    const source = fs.readFileSync(path.join(__dirname, '../modules/lifecycle-scope.js'), 'utf8').replace(/^export /gm, '');
    vm.runInContext(`${source}\nthis.create = createLifecycleScope;`, sandbox);
    const scope = sandbox.create();
    const target = {
        addEventListener() {},
        removeEventListener: (...args) => removed.push(args),
    };
    scope.listen(target, 'click', () => {});
    scope.observe({}, {}, () => {});
    scope.timeout(() => {}, 50);
    scope.interval(() => {}, 50);
    scope.dispose();
    scope.dispose();

    assert.equal(removed.length, 1);
    assert.equal(observer.observed, true);
    assert.equal(observer.disconnected, 1);
    assert.deepEqual(cleared.sort(), [7, 8]);
});
