const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');

function load(file, names, env) {
    const source = fs.readFileSync(path.join(__dirname, '../modules/gallery', file), 'utf8')
        .replace(/^import .*;\r?\n/gm, '').replace(/^export /gm, '');
    return vm.runInNewContext(source + '\n({' + names + '})', { console, ...env });
}

test('viewers share folder reads, back off, ignore stale results and stop on close', async () => {
    const timers = new Map();
    const api = load('runtime.js', 'subscribeList,refreshFolder,releaseWindows', {
        setTimeout(fn, delay) { timers.set(fn, delay); return fn; },
        clearTimeout(fn) { timers.delete(fn); },
    });
    function tick(delay) {
        assert.equal(timers.size, 1);
        const [fn, ms] = timers.entries().next().value;
        assert.equal(ms, delay);
        timers.delete(fn);
        return fn();
    }
    const a = { isConnected:true }, b = { isConnected:true };
    let reads = 0;
    const fetch = async () => [++reads];
    const apply = (root, files) => { root.last = files[0]; return false; };
    for (const root of [a,b]) api.subscribeList(root, 'same', fetch, apply);
    await tick(2000);
    assert.equal(a.last, 1);
    assert.equal(b.last, 1);
    const pending = tick(4000);
    api.refreshFolder('same');
    await pending;
    assert.equal(a.last, 1);
    a.isConnected = false;
    api.releaseWindows();
    await tick(150);
    assert.equal(b.last, 3);
    assert.equal(a.last, 1);
    b.isConnected = false;
    api.releaseWindows();
    assert.equal(timers.size, 0);
});

test('randomized checkpoints split order, preserve old saves and switch between viewers', () => {
    const data = new Map();
    const key = 'SillyTavernPlus.gallery.resumeSessions.v1';
    data.set(key, JSON.stringify({ legacy:{order:['old'],randomized:true} }));
    let writes = 0;
    const api = load('settings.js','stplusGalleryGetResumeSession,stplusGallerySaveResumeSession,stplusGalleryClearResumeSession',{
        document:{ dispatchEvent() {} }, CustomEvent:class {},
        localStorage:{
            getItem:k=>data.get(k),
            setItem(k,v){ if(k !== key) writes++; data.set(k,v); },
            removeItem:k=>data.delete(k),
        },
    });
    const order = ['first','second'];
    const save = (items,position) => api.stplusGallerySaveResumeSession('legacy',{ randomized:true, order:items, position });
    assert.equal(api.stplusGalleryGetResumeSession('legacy').order[0],'old');
    save(order,1);
    save(order,2);
    assert.equal(writes,1);
    assert.equal(data.get(key).includes('second'),false);
    save(['another'],1);
    save(order,2);
    assert.equal(api.stplusGalleryGetResumeSession('legacy').order[1],'second');
    api.stplusGalleryClearResumeSession('legacy');
    assert.equal(data.size,1);
    assert.equal(api.stplusGalleryGetResumeSession('legacy'),null);
});

test('cache bounds evict least recently used items without removing open folders', () => {
    const {RecentCache} = load('gallery-controls.js','RecentCache',{
        document:{querySelectorAll:()=>[{_stplusGalleryGalleryFolder:'live'}]},
    });
    const cache = new RecentCache(3,true);
    cache.set('live',1).set('a',2).set('b',3);
    cache.get('a');
    cache.set('c',4);
    assert.deepEqual([...cache.keys()],['live','a','c']);
});
