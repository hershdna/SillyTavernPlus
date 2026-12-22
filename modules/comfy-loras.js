import { comfyRead, installImporter } from './comfy-workflows.js';

const loaders = new Set(['LoraLoader', 'LoraLoaderModelOnly']);
const modelOnlyTypes = new Set(['UNETLoader', 'UnetLoaderGGUF', 'UnetLoaderGGUFAdvanced', 'LoraLoaderModelOnly']);
const modelOnly = node => modelOnlyTypes.has(node?.class_type);
const normalize = name => name.replaceAll('\\', '/');
const identity = (id, node) => JSON.stringify([id, node.class_type, node.inputs.lora_name]);

export function inspect(graph) {
    const editable = [], targets = [], unsupported = [];
    for (const [id, node] of Object.entries(graph)) {
        const { class_type: type, inputs } = node;
        if (!inputs || !type) continue;
        if (modelOnly(node) || ['CheckpointLoaderSimple', 'CheckpointLoader'].includes(type)) targets.push(id);
        if (!loaders.has(type)) {
            if (/lora/i.test(type)) unsupported.push(type);
            continue;
        }
        if (type === 'LoraLoader') targets.push(id);
        if (typeof inputs.lora_name === 'string' && !inputs.lora_name.includes('%')
            && Number.isFinite(inputs.strength_model) && Array.isArray(inputs.model)
            && (type === 'LoraLoaderModelOnly' || (Number.isFinite(inputs.strength_clip) && Array.isArray(inputs.clip)))) {
            editable.push(id);
        } else unsupported.push(type + ' #' + id);
    }
    const connected = new Set();
    let ambiguous = false;
    for (const id of targets) {
        const uses = Object.values(graph).flatMap(n => Object.values(n.inputs ?? {})
            .filter(link => Array.isArray(link) && String(link[0]) === id && [0, 1].includes(link[1]))
            .map(() => n));
        const next = uses.find(n => loaders.has(n.class_type) && String(n.inputs.model?.[0]) === id);
        if (!next) continue;
        connected.add(id);
        if (modelOnly(graph[id])) {
            if (uses.length !== 1) ambiguous = true;
            continue;
        }
        if (uses.length !== 2 || uses.some(n => n !== next)
            || String(next.inputs.model?.[0]) !== id || String(next.inputs.clip?.[0]) !== id) ambiguous = true;
    }
    const ends = targets.filter(id => !connected.has(id));
    return { editable, targets, unsupported, auto: !ambiguous && ends.length === 1 ? ends[0] : '' };
}

export function applyLoras(graph, profile) {
    const { editable, targets, auto } = inspect(graph);
    const seen = new Set(Object.values(graph).map(n => n.inputs?.lora_name)
        .filter(name => typeof name === 'string').map(normalize));
    const extra = profile.extra.filter(item => {
        const name = normalize(item.name);
        if (!item.enabled || seen.has(name)) return false;
        seen.add(name);
        return true;
    });
    const target = profile.target || auto;
    if (extra.length && !targets.includes(target)) throw new Error('Choose a LoRA insertion point in Image Generation.');
    const copy = structuredClone(graph);
    let changed = false;
    for (const id of editable) {
        const edit = profile.edits[identity(id, graph[id])];
        if (!edit) continue;
        const inputs = copy[id].inputs;
        inputs.strength_model = edit.enabled ? edit.model : 0;
        if ('strength_clip' in inputs) inputs.strength_clip = edit.enabled ? edit.clip : 0;
        changed = true;
    }
    if (!extra.length) return changed ? copy : graph;
    const consumers = Object.values(copy);
    const onlyModel = modelOnly(graph[target]);
    let previous = target;
    let number = 0;
    for (const item of extra) {
        while (Object.hasOwn(copy, String(++number))) continue;
        copy[number] = onlyModel ? {
            class_type: 'LoraLoaderModelOnly',
            inputs: { model: [previous, 0], lora_name: item.name, strength_model: item.model },
        } : { class_type: 'LoraLoader', inputs: {
            model: [previous, 0], clip: [previous, 1], lora_name: item.name,
            strength_model: item.model, strength_clip: item.clip,
        } };
        previous = String(number);
    }
    let linked = false;
    for (const node of consumers) {
        for (const link of Object.values(node.inputs ?? {})) {
            if (Array.isArray(link) && String(link[0]) === target && (link[1] === 0 || (!onlyModel && link[1] === 1))) {
                link[0] = previous;
                linked = true;
            }
        }
    }
    if (!linked) throw new Error('The selected LoRA insertion point has no connected outputs.');
    return copy;
}

let context, settings, panel, activeKey;
const sd = () => context.extensionSettings.sd;
function keys() {
    const { comfy_url, comfy_workflow } = sd();
    const live = window.SillyTavern.getContext();
    const avatar = live.characters?.[live.characterId]?.avatar;
    const key = id => JSON.stringify([comfy_url, comfy_workflow, id]);
    return [key(null), avatar && !live.groupId ? key(avatar) : null];
}
function current() {
    const [global, character] = keys();
    return character && settings.comfyLoras[character] ? character : global;
}

export function generationOptions(init) {
    if (!settings.comfyLorasEnabled || !sd() || typeof init?.body !== 'string') return init;
    const profile = settings.comfyLoras[current()];
    if (!profile || (!profile.extra.some(x => x.enabled) && !Object.keys(profile.edits).length)) return init;
    const body = JSON.parse(init.body);
    if (body.url !== sd().comfy_url || typeof body.prompt !== 'string') return init;
    const wrapper = JSON.parse(body.prompt);
    const graph = applyLoras(wrapper.prompt, profile);
    if (graph === wrapper.prompt) return init;
    wrapper.prompt = graph;
    return { ...init, body: JSON.stringify({ ...body, prompt: JSON.stringify(wrapper) }) };
}

function element(parent, tag, text = '', cls = '') {
    const el = document.createElement(tag);
    el.className = cls;
    el.textContent = text;
    parent.append(el);
    return el;
}
function button(parent, label, action) {
    const btn = element(parent, 'button', label, 'menu_button');
    btn.type = 'button';
    btn.onclick = action;
}
let revision = 0;
let catalog;
async function load() {
    const token = ++revision;
    if (!panel?.open) return;
    const body = panel.lastElementChild;
    body.textContent = 'Reading workflow…';
    const key = current();
    activeKey = key;
    try {
        const response = await fetch('/api/sd/comfy/workflow', {
            method: 'POST', headers: context.getRequestHeaders(),
            body: JSON.stringify({ file_name: sd().comfy_workflow }),
        });
        if (!response.ok) throw new Error('Cannot read workflow.');
        const graph = JSON.parse(await response.json());
        if (token === revision && key === current()) render(body, graph, key);
    } catch (error) {
        if (token === revision) body.textContent = error.message;
    }
}

function render(body, graph, key) {
    body.replaceChildren();
    const { editable, targets, unsupported, auto } = inspect(graph);
    const [global, character] = keys();
    const profiles = settings.comfyLoras;
    const profile = structuredClone(profiles[key] ?? { edits: {}, extra: [], target: '' });
    const save = (redraw = true) => {
        if (key !== current()) return load();
        profiles[key] = profile;
        context.saveSettingsDebounced();
        if (redraw) render(body, graph, key);
    };
    const row = () => element(body, 'div', '', 'flex-container alignItemsCenter');
    const header = row();
    element(header, 'strong', key === character ? 'Character override' : 'Global');
    if (character) button(header, key === character ? 'Remove character override' : 'Customize for character', () => {
        if (key === character) delete profiles[character];
        else profiles[character] = structuredClone(profile);
        context.saveSettingsDebounced();
        load();
    });
    button(header, 'Refresh', () => { catalog = null; load(); });
    button(header, 'Reset to workflow', () => {
        profile.edits = {};
        profile.extra = [];
        profile.target = '';
        save();
    });
    const rows = new Map();
    let dragging;
    function itemRow(item, commit, remove, index) {
        const line = row();
        rows.set(normalize(item.name), line);
        if (index !== undefined) {
            const grip = element(line, 'span', '⠿');
            grip.title = 'Drag to reorder';
            grip.draggable = true;
            grip.style.cursor = 'grab';
            grip.ondragstart = event => {
                dragging = index;
                event.dataTransfer.setData('text/plain', item.name);
            };
            grip.ondragend = () => { dragging = undefined; };
            line.ondragover = event => { if (dragging !== undefined) event.preventDefault(); };
            line.ondrop = event => {
                if (dragging === undefined) return;
                event.preventDefault();
                profile.extra.splice(index, 0, ...profile.extra.splice(dragging, 1));
                save();
            };
        }
        const check = element(line, 'input');
        check.type = 'checkbox';
        check.checked = item.enabled;
        check.setAttribute('aria-label', 'Enable ' + item.name);
        check.onchange = () => { item.enabled = check.checked; commit(); };
        const name = element(line, 'span', item.name, 'flex1');
        name.style.overflowWrap = 'anywhere';
        for (const prop of ['model', 'clip']) {
            if (index !== undefined && prop === 'clip' && modelOnly(graph[profile.target || auto])) continue;
            if (item[prop] === undefined) continue;
            const label = element(line, 'label', prop === 'clip' ? 'CLIP ' : 'Model ');
            const field = element(label, 'input', '', 'text_pole');
            field.type = 'number';
            field.step = 'any';
            field.style.width = '5em';
            field.value = item[prop];
            field.onchange = () => {
                if (!Number.isFinite(field.valueAsNumber)) return void (field.value = item[prop]);
                item[prop] = field.valueAsNumber;
                commit();
            };
        }
        if (index > 0) button(line, '↑', () => {
            profile.extra.splice(index - 1, 0, ...profile.extra.splice(index, 1));
            save();
        });
        button(line, index === undefined ? 'Reset' : 'Remove', remove);
    }
    element(body, 'strong', 'Workflow');
    if (!editable.length) element(body, 'small', 'No editable LoRAs.');
    for (const id of editable) {
        const inputs = graph[id].inputs;
        const token = identity(id, graph[id]);
        const item = profile.edits[token] ?? { name: inputs.lora_name, enabled: true,
            model: inputs.strength_model, clip: inputs.strength_clip };
        itemRow(item, () => { profile.edits[token] = item; save(false); },
            () => { delete profile.edits[token]; save(); });
    }
    if (unsupported.length) element(body, 'small', 'Managed by workflow only – ' + unsupported.join(', '));
    element(body, 'strong', 'Additional');
    const select = element(body, 'select', '', 'text_pole');
    select.add(new Option(auto ? 'Automatic · after #' + auto + ' · ' + graph[auto].class_type : 'Choose insertion point', ''));
    for (const id of targets) select.add(new Option('After #' + id + ' · ' + (graph[id]._meta?.title || graph[id].class_type), id));
    select.value = profile.target;
    select.onchange = () => { profile.target = select.value; save(); };
    if (modelOnly(graph[profile.target || auto])) element(body, 'small', 'Model only · leaves the text encoder unchanged.');
    profile.extra.forEach((item, i) => itemRow(item, () => save(false),
        () => { profile.extra.splice(i, 1); save(); }, i));
    const add = row();
    const input = element(add, 'input', '', 'text_pole flex1');
    input.placeholder = 'Search or enter LoRA filename';
    const list = element(add, 'datalist');
    list.id = 'stplus-lora-files';
    input.setAttribute('list', list.id);
    const status = element(body, 'small');
    let requested = false;
    input.onfocus = async () => {
        if (requested) return;
        requested = true;
        try {
            const url = new URL(sd().comfy_url);
            if (!['http:', 'https:'].includes(url.protocol)) throw new Error();
            url.pathname = url.pathname.replace(/\/$/, '') + '/object_info/LoraLoader';
            if (catalog?.url !== url.href) {
                const info = await comfyRead(sd().comfy_url, 'object_info/LoraLoader');
                const files = info.LoraLoader.input.required.lora_name;
                const names = files[0] === 'COMBO' ? files[1]?.options : files[0];
                if (!Array.isArray(names) || !input.isConnected) throw new Error();
                catalog = { url: url.href, names };
            }
            const names = catalog.names;
            for (const name of names) list.append(new Option(name, name));
            status.textContent = names.length + ' installed LoRAs';
        } catch {
            status.textContent = 'Cannot list ComfyUI files. Enter the exact relative filename including extension.';
        }
    };
    button(add, 'Add', () => {
        const name = input.value.trim();
        if (!name) return;
        if (!targets.includes(profile.target || auto)) return void (status.textContent = 'Choose a connected insertion point first.');
        const existing = [...Object.values(graph).map(n => n.inputs?.lora_name), ...profile.extra.map(x => x.name)];
        if (existing.some(x => typeof x === 'string' && normalize(x) === normalize(name))) {
            status.textContent = 'Already included – ' + name;
            const row = rows.get(normalize(name));
            row?.scrollIntoView({ block: 'nearest' });
            row?.animate([{ backgroundColor: '#eaa13888' }, { backgroundColor: 'transparent' }], 1500);
            return;
        }
        profile.extra.push({ name, enabled: true, model: 1, clip: 1 });
        save();
    });
}

export function refresh() {
    if (!settings.comfyLorasEnabled) {
        document.getElementById('stplus-import-workflow')?.remove();
        panel?.remove();
        panel = null;
        revision++;
        return;
    }
    const workflow = document.getElementById('sd_comfy_workflow');
    if (!workflow || panel?.isConnected) return;
    installImporter(context);
    panel = document.createElement('details');
    panel.id = 'stplus-comfy-loras';
    element(panel, 'summary', 'LoRAs');
    element(panel, 'div', '', 'flex-container flexFlowColumn');
    panel.ontoggle = load;
    workflow.parentElement.after(panel);
}

export function initialize(ctx, config) {
    context = ctx;
    settings = config;
    const original = window.fetch;
    window.fetch = async function (input, init) {
        if (input === '/api/sd/comfy/generate') {
            try { init = generationOptions(init); }
            catch (error) {
                window.toastr?.error(error.message, 'ComfyUI LoRAs');
                throw error;
            }
        }
        return original.call(window, input, init);
    };
    const update = () => {
        refresh();
        if (panel?.open && activeKey !== current()) load();
    };
    context.eventSource.on(context.eventTypes.CHAT_CHANGED, update);
    context.eventSource.on(context.eventTypes.APP_READY, update);
    const workflow = document.getElementById('sd_comfy_workflow');
    if (workflow) new MutationObserver(update).observe(workflow, { childList: true });
    document.addEventListener('change', event => {
        if (['sd_comfy_workflow', 'sd_comfy_url'].includes(event.target.id)) load();
    });
    refresh();
}
