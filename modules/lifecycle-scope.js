// Own timers, listeners, and observers as one disposable feature lifetime.
// Small modules can use this directly; larger modules can create narrower
// scopes for a window or a native UI transition.
export function createLifecycleScope() {
    const cleanups = new Set();
    let disposed = false;

    const addCleanup = (cleanup) => {
        if (disposed) {
            cleanup();
            return () => {};
        }
        cleanups.add(cleanup);
        return () => {
            if (!cleanups.delete(cleanup)) return;
            cleanup();
        };
    };

    return {
        listen(target, type, listener, options) {
            if (!target?.addEventListener) return () => {};
            target.addEventListener(type, listener, options);
            return addCleanup(() => target.removeEventListener(type, listener, options));
        },
        observe(target, options, callback) {
            if (typeof MutationObserver !== 'function' || !target) return null;
            const observer = new MutationObserver(callback);
            observer.observe(target, options);
            addCleanup(() => observer.disconnect());
            return observer;
        },
        timeout(callback, delay = 0) {
            const timer = window.setTimeout(() => {
                cleanups.delete(cleanup);
                callback();
            }, delay);
            const cleanup = () => window.clearTimeout(timer);
            addCleanup(cleanup);
            return timer;
        },
        interval(callback, delay) {
            const timer = window.setInterval(callback, delay);
            addCleanup(() => window.clearInterval(timer));
            return timer;
        },
        dispose() {
            if (disposed) return;
            disposed = true;
            [...cleanups].forEach(cleanup => cleanup());
            cleanups.clear();
        },
    };
}
