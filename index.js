(() => {
    'use strict';

    const RUNTIME_KEY = '__stplusRuntime';

    // The manifest entrypoint is loaded as a classic script. Capture its
    // source URL while document.currentScript is still available, then use
    // that URL to resolve sibling modules. import.meta is invalid syntax in
    // a classic script and would prevent the entire extension from loading.
    const extensionScript = document.currentScript
        || Array.from(document.scripts).find((script) => script.src.includes('SillyTavernPlus') && script.src.includes('/index.js'));
    const extensionRoot = extensionScript?.src
        ? new URL('./', extensionScript.src)
        : new URL('./', window.location.href);
    // Use a changing query parameter so reloaded extensions receive the
    // current module source instead of a stale ESM cache entry.
    const MODULE_CACHE_VERSION = '0.5.310';
    const loadModule = (name) => {
        const moduleUrl = new URL('modules/' + name + '.js?v=' + MODULE_CACHE_VERSION, extensionRoot);
        return import(moduleUrl);
    };

    async function initialize() {
        const context = window.SillyTavern?.getContext?.();
        if (!context || !document.body) {
            window.setTimeout(initialize, 250);
            return;
        }

        // The Extensions panel can execute an entry script again in the same
        // document. Modules own global listeners and observers, so a second
        // bootstrap would otherwise stack those handlers. Keep the existing
        // runtime alive and simply refresh its current UI.
        const existingRuntime = window[RUNTIME_KEY];
        if (existingRuntime?.initializing || existingRuntime?.initialized) {
            existingRuntime.refresh?.();
            return;
        }
        const runtime = { initializing: true, initialized: false, refresh: null };
        window[RUNTIME_KEY] = runtime;

        try {
            const [settingsStore, greetingMods, greetingTags, lorebookMods, chatLorebooks, branchingChats, chatVisibleEdit, streamingScroll, chatHistory, personaCombination, characterDescriptionTags, characterInstructions, chatCounts, settingsPanel, movingUiResize, movingUiDrag, movingUiFront, movingUiWindowManager, gallery] = await Promise.all([
                loadModule('settings-store'),
                loadModule('greeting-mods'),
                loadModule('greeting-tags'),
                loadModule('lorebook-mods'),
                loadModule('chat-lorebooks'),
                loadModule('branching-chats'),
                loadModule('chat-visible-edit'),
                loadModule('streaming-scroll'),
                loadModule('chat-history'),
                loadModule('persona-combination'),
                loadModule('character-description-tags'),
                loadModule('character-instructions'),
                loadModule('chat-counts'),
                loadModule('settings-panel'),
                loadModule('movingui-resize'),
                loadModule('movingui-drag'),
                loadModule('movingui-front'),
                loadModule('movingui-window-manager'),
                loadModule('gallery/index'),
            ]);
            const settings = settingsStore.initializeSettings(context);
            const layout = await loadModule('movingui-layout');
            layout.initialize(context, settings);
            // greeting-tags is a default-exported module, unlike the other
            // feature modules in this list. Normalize its namespace here so a
            // fresh SillyTavern load initializes the complete extension.
            const greetingTagsApi = greetingTags.default ?? greetingTags;

            greetingMods.initialize(settings);
            greetingTagsApi.initialize(context, settings);
            lorebookMods.initialize(context, settings);
            chatLorebooks.initialize(context, settings);
            branchingChats.initialize(context, settings);
            chatVisibleEdit.initialize(context, settings);
            streamingScroll.initialize(context);
            chatHistory.initialize(context, settings);
            personaCombination.initialize(context, settings);
            characterDescriptionTags.initialize(context, settings);
            characterInstructions.initialize(context, settings);
            chatCounts.initialize();
            gallery.initialize();
            const comfy = await loadModule('comfy-loras').catch(error => console.error('ST+ LoRAs', error));
            comfy?.initialize(context, settings);
            movingUiResize.initialize(context, settings);
            movingUiDrag.initialize(context, settings);
            movingUiFront.initialize(context, settings);
            movingUiWindowManager.initialize(context, settings);
            settingsPanel.initialize(settings, {
                onGreetingModsChanged: () => greetingMods.refresh(),
                onGreetingTagsChanged: () => greetingTagsApi.refresh(),
                onBranchingChatsChanged: () => branchingChats.refresh(),
                onFormattedMessageEditChanged: () => chatVisibleEdit.refresh(),
                onPersonaCombinationChanged: () => personaCombination.refresh(),
                onCharacterDescriptionTagsChanged: () => characterDescriptionTags.refresh(),
                onCharacterInstructionsChanged: () => characterInstructions.refresh(),
                onChatHistoryChanged: () => chatHistory.refresh(),
                onLorebookModsChanged: () => lorebookMods.refresh(),
                onChatLorebooksChanged: () => chatLorebooks.refresh(),
                onMovingUiResizeChanged: () => movingUiResize.refresh(),
                onMovingUiProtectionChanged: () => layout.refresh(),
                onMovingUiDragChanged: () => movingUiDrag.refresh(),
                onMovingUiBringToFrontChanged: () => movingUiFront.refresh(),
                onMovingUiOpenOnTopChanged: () => movingUiFront.refresh(),
                onMovingUiUnboundedResizeChanged: () => movingUiResize.refresh(),
                onMovingUiWindowManager: () => movingUiWindowManager.open(),
                onGalleryChanged: () => gallery.refresh(),
                onComfyChanged: () => comfy?.refresh(),
            });

            let scanScheduled = false;
            let fullScan = true;
            const scan = () => {
                scanScheduled = false;
                const includeFeatures = fullScan;
                fullScan = false;
                if (!includeFeatures) return refreshWindows();
                greetingMods.refresh();
                lorebookMods.refresh();
                chatLorebooks.refresh();
                // Branching chats owns its own chat lifecycle and graph
                // synchronization. Do not refresh it for unrelated UI
                // mutations such as MovingUI z-index changes.
                settingsPanel.refresh();
                chatVisibleEdit.refresh();
                chatHistory.refreshToolbar();
                characterDescriptionTags.refresh();
                characterInstructions.refresh();
                refreshWindows();
            };
            const refreshWindows = () => {
                movingUiResize.refresh();
                movingUiDrag.refresh();
                movingUiFront.refresh();
                movingUiWindowManager.refresh();
            };
            // A refresh writes into watched drawers. Route those synchronous
            // writes to local consumers without requesting another global scan.
            const runScheduledScan = () => {
                try {
                    scan();
                } finally {
                    const own = observer.takeRecords();
                    if (own.length) routeMutations(own, false);
                }
            };
            const scheduleScan = (windowsOnly = false) => {
                if (!windowsOnly) fullScan = true;
                if (scanScheduled) return;
                scanScheduled = true;
                if (typeof requestAnimationFrame === 'function') requestAnimationFrame(runScheduledScan);
                else window.setTimeout(runScheduledScan, 0);
            };
            const frontingMutationSelector = '#movingDivs, #top-settings-holder, #top-bar, [data-dragged], [role="dialog"], .stplus-branching-window, .ui-dialog, .ui-autocomplete, .popup';
            const branchingWindowSelector = '#stplus-branching-chats-window';
            const isInsideBranchingWindow = (element) => {
                const branchingWindow = document.querySelector(branchingWindowSelector);
                return element instanceof Element && branchingWindow instanceof Element
                    && element !== branchingWindow
                    && branchingWindow.contains(element);
            };
            const isRelevantMutation = (mutation) => {
                const target = mutation.target instanceof Element ? mutation.target : null;
                // Rendering selection must not trigger another global scan:
                // the branch module rebuilds its buttons during a scan, and
                // observing those children can detach the button being clicked.
                if (isInsideBranchingWindow(target)) return false;
                if (target === document.body || target?.matches(frontingMutationSelector) || target?.closest(`.alternate_grettings, #WorldInfo, #wiCheckboxes, #wiActivationSettings, #top-settings-holder, #top-bar, #extensionTopBar, ${frontingMutationSelector}`)) return true;
                return Array.from(mutation.addedNodes).some((node) => {
                    if (!(node instanceof Element)) return false;
                    if (node.matches(branchingWindowSelector)) return true;
                    if (isInsideBranchingWindow(node)) return false;
                    return node.matches(`.alternate_grettings, #WorldInfo, #wiCheckboxes, #wiActivationSettings, #top-settings-holder, #top-bar, #extensionTopBar, ${frontingMutationSelector}`)
                        || node.parentElement?.matches('#movingDivs, #top-settings-holder, #top-bar')
                        || Boolean(node.querySelector(`.alternate_grettings, #WorldInfo, #wiCheckboxes, #wiActivationSettings, #top-settings-holder, #top-bar, #extensionTopBar, ${frontingMutationSelector}`));
                });
            };

            scan();
            // Perform the branch module's initial install/sync once. Later
            // generic UI scans intentionally leave its selection state alone.
            branchingChats.refresh();
            const routeMutations = (mutations, allowScan) => {
                const counts = [];
                const children = [];
                let windowsOnly = false;
                let needsScan = false;
                for (const record of mutations) {
                    if (record.type !== 'attributes') counts.push(record);
                    if (record.type === 'childList') children.push(record);
                    if (!allowScan || needsScan || record.type === 'characterData' || !isRelevantMutation(record)) continue;
                    if (record.type !== 'attributes' || record.target === document.body) {
                        needsScan = true;
                    } else {
                        windowsOnly = true;
                    }
                }
                if (needsScan || windowsOnly) scheduleScan(!needsScan);
                if (children.length) greetingTagsApi.handleMutations(children);
                if (counts.length) chatCounts.handleMutations(counts);
            };
            const observer = new MutationObserver(records => routeMutations(records, true));
            observer.observe(document.body, {
                attributes: true,
                attributeFilter: ['class', 'style', 'hidden', 'aria-hidden', 'data-dragged'],
                characterData: true,
                childList: true,
                subtree: true,
            });
            runtime.refresh = () => {
                chatHistory.refresh();
                greetingTagsApi.refresh();
                personaCombination.refresh();
                chatCounts.refresh();
                scheduleScan();
            };
            runtime.initialized = true;
            runtime.initializing = false;
        } catch (error) {
            runtime.initializing = false;
            runtime.initialized = false;
            console.error('[SillyTavernPlus] Failed to initialize:', error);
        }
    }

    initialize();
})();
