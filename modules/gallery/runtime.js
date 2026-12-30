const cleanups = new Map();
const folderChecks = new Map();
const groups = new Map();
let checkTimer;

export function onClose(root, cleanup) {
  if (!cleanups.has(root)) cleanups.set(root, []);
  cleanups.get(root).push(cleanup);
}

export function releaseWindows(all = false) {
  for (const [root, callbacks] of cleanups) {
    if (!all && root.isConnected) continue;
    cleanups.delete(root);
    for (const callback of callbacks) {
      try { callback(); } catch (error) { console.warn('[ST+ Gallery] Window cleanup failed', error); }
    }
  }
}

// Native code can assign input.value without dispatching a change event.
export function watchFolder(root, check) {
  folderChecks.set(root, check);
  if (!checkTimer) checkTimer = setInterval(() => {
    if (!document.hidden) for (const check of folderChecks.values()) check();
  }, 2000);
  onClose(root, () => {
    folderChecks.delete(root);
    if (!folderChecks.size) {
      clearInterval(checkTimer);
      checkTimer = null;
    }
  });
}

function schedule(group, delay) {
  clearTimeout(group.timer);
  group.timer = setTimeout(async () => {
    const root = group.viewers.keys().next().value;
    if (!root) return;
    group.loading = true;
    let changed = false;
    try {
      const files = await group.fetch(root);
      if (files && !group.dirty) {
        for (const [viewer, apply] of group.viewers) {
          if (viewer.isConnected && apply(viewer, files)) changed = true;
        }
      }
    } catch (error) {
      console.warn('[ST+ Gallery] Folder refresh failed', error);
    } finally {
      group.loading = false;
      if (group.viewers.size) {
        group.delay = changed || group.dirty ? 2000 : Math.min(group.delay * 2, 10000);
        schedule(group, group.dirty ? 150 : group.delay);
        group.dirty = false;
      }
    }
  }, delay);
}

export function refreshFolder(folder) {
  const group = groups.get(folder);
  if (!group) return;
  if (group.loading) group.dirty = true;
  else schedule(group, 150);
}

export function subscribeList(root, folder, fetch, apply) {
  let group = groups.get(folder);
  if (!group) {
    group = { fetch, viewers: new Map(), delay: 2000 };
    groups.set(folder, group);
    schedule(group, group.delay);
  }
  group.viewers.set(root, apply);
  onClose(root, () => {
    group.viewers.delete(root);
    if (!group.viewers.size) {
      clearTimeout(group.timer);
      groups.delete(folder);
    }
  });
}
