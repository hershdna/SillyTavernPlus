const widgets = {
    CheckpointLoaderSimple: ['ckpt_name'],
    CheckpointLoader: ['config_name', 'ckpt_name'],
    CLIPLoader: ['clip_name', 'type', 'device'],
    DualCLIPLoader: ['clip_name1', 'clip_name2', 'type', 'device'],
    CLIPTextEncode: ['text'],
    CLIPSetLastLayer: ['stop_at_clip_layer'],
    VAELoader: ['vae_name'],
    VAEDecode: [], VAEEncode: [], PreviewImage: [],
    SaveImage: ['filename_prefix'],
    UNETLoader: ['unet_name', 'weight_dtype'],
    EmptyLatentImage: ['width', 'height', 'batch_size'],
    EmptySD3LatentImage: ['width', 'height', 'batch_size'],
    ModelSamplingAuraFlow: ['shift', 'sampling'],
    LoraLoader: ['lora_name', 'strength_model', 'strength_clip'],
    LoraLoaderModelOnly: ['lora_name', 'strength_model'],
    KSampler: ['seed', 'steps', 'cfg', 'sampler_name', 'scheduler', 'denoise'],
    KSamplerAdvanced: ['add_noise', 'noise_seed', 'steps', 'cfg', 'sampler_name', 'scheduler', 'start_at_step', 'end_at_step', 'return_with_leftover_noise'],
};
const apiHint = 'Export this workflow from ComfyUI in API format.';
function convert(data) {
    const links = new Map(data.links.map(link => Array.isArray(link)
        ? [link[0], [String(link[1]), link[2]]]
        : [link.id, [String(link.origin_id), link.origin_slot]]));
    const graph = Object.create(null);
    for (const node of data.nodes) {
        if (node.mode === 2 || ['Note', 'MarkdownNote'].includes(node.type)) continue;
        const fields = Object.hasOwn(widgets, node.type) && widgets[node.type];
        if (!fields || node.mode || !Number.isInteger(node.id)) throw Error('Unsupported node ' + node.type + '. ' + apiHint);
        const values = [...(node.widgets_values ?? [])];
        const seed = fields.findIndex(x => x === 'seed' || x === 'noise_seed');
        if (seed >= 0 && ['randomize', 'fixed', 'increment', 'decrement'].includes(values[seed + 1])) values.splice(seed + 1, 1);
        const inputs = Object.create(null);
        if (values.length !== fields.length && !(fields.at(-1) === 'device' && values.length === fields.length - 1)) {
            throw Error('Unexpected widgets in ' + node.type + '. ' + apiHint);
        }
        const widgetNames = (node.inputs ?? []).filter(input => input.widget).map(input => input.name);
        const names = widgetNames.length === values.length ? widgetNames : fields;
        values.forEach((value, i) => { inputs[names[i]] = value; });
        for (const input of node.inputs ?? []) {
            if (input.link == null) continue;
            if (!links.has(input.link)) throw Error('Missing connection. ' + apiHint);
            inputs[input.name] = links.get(input.link);
        }
        graph[node.id] = { class_type: node.type, inputs };
        if (node.title) graph[node.id]._meta = { title: node.title };
    }
    return graph;
}

export function workflowGraph(data) {
    const graph = Array.isArray(data?.nodes) ? convert(data) : data?.prompt?.class_type ? data : data?.prompt ?? data;
    const entries = Object.entries(graph ?? {});
    if (!entries.length || entries.some(([id, node]) => !/^[\w:.-]+$/.test(id) || Object.hasOwn(Object.prototype, id)
        || typeof node?.class_type !== 'string' || !node.inputs || typeof node.inputs !== 'object' || Array.isArray(node.inputs))) {
        throw Error('Invalid ComfyUI workflow. ' + apiHint);
    }
    for (const [, node] of entries) {
        for (const value of Object.values(node.inputs)) {
            if (Array.isArray(value) && value.length === 2 && Number.isInteger(value[1]) && !Object.hasOwn(graph, value[0])) {
                throw Error('A node references a missing input. ' + apiHint);
            }
        }
    }
    return graph;
}

export function mappings(graph) {
    const fields = [];
    const roles = new Map();
    for (const node of Object.values(graph)) {
        for (const [name, role] of [['positive', 'prompt'], ['negative', 'negative_prompt']]) {
            const link = node.inputs[name];
            if (!Array.isArray(link)) continue;
            const id = String(link[0]);
            if (!roles.has(id)) roles.set(id, new Set());
            roles.get(id).add(role);
        }
    }
    const params = { seed:'seed', noise_seed:'seed', width:'width', height:'height', steps:'steps',
        cfg:'scale', sampler_name:'sampler', scheduler:'scheduler', ckpt_name:'model', vae_name:'vae', denoise:'denoise' };
    for (const [id, node] of Object.entries(graph)) {
        for (const [field, value] of Object.entries(node.inputs)) {
            if (!['string','number'].includes(typeof value)) continue;
            const choices = field === 'text' ? ['prompt','negative_prompt'] : Object.hasOwn(params, field) ? [params[field]] : [];
            if (!choices.length) continue;
            const existing = choices.find(key => value === '%' + key + '%');
            const suggested = field === 'text' && roles.get(id)?.size === 1 ? [...roles.get(id)][0]
                : ['seed','noise_seed'].includes(field) ? 'seed' : '';
            fields.push({ id, field, choices, existing, suggested: existing || suggested });
        }
    }
    return fields;
}

export async function comfyRead(base, path) {
    const url = new URL(base);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw Error('Check the ComfyUI URL.');
    const endpoint = url.origin + url.pathname.replace(/\/+$/, '') + '/' + path;
    for (const address of ['/proxy/' + encodeURIComponent(endpoint), endpoint]) {
        try {
            const response = await fetch(address, { credentials: address === endpoint ? 'omit' : 'same-origin',
                signal: AbortSignal.timeout(8000), cache: 'no-store' });
            if (response.ok) return await response.json();
        } catch { /* Direct access also works on servers configured for CORS. */ }
    }
    throw Error('Cannot reach ComfyUI. Check the server URL or import a JSON file.');
}

export function installImporter(context) {
    const select = document.getElementById('sd_comfy_workflow');
    if (!select || document.getElementById('stplus-import-workflow')) return;
    const trigger = document.createElement('button');
    trigger.id = 'stplus-import-workflow';
    trigger.type = 'button';
    trigger.textContent = 'Import';
    trigger.title = 'Import a ComfyUI workflow';
    trigger.className = 'menu_button';
    select.parentElement.append(trigger);
    trigger.onclick = () => openImporter(context, select);
}

function openImporter(ctx, select) {
    const dialog = document.createElement('dialog');
    dialog.className = 'stplus-comfy-import';
    dialog.innerHTML = `
        <h3>Import ComfyUI workflow</h3>
        <label>Saved in ComfyUI<select class="text_pole"></select></label>
        <button type="button" class="menu_button">Refresh</button>
        <label>Or choose a JSON file<input type="file" accept=".json,application/json"></label>
        <small role="status"></small>
        <section hidden>
            <label>Save in SillyTavern as<input type="text" class="text_pole"></label>
            <p>Choose which inputs SillyTavern controls. Other values stay as saved in ComfyUI.</p>
            <div></div>
        </section>
        <footer><button type="button" class="menu_button">Cancel</button>
        <button type="button" class="menu_button" disabled>Import and select</button></footer>`;
    const [refresh, cancel, save] = dialog.querySelectorAll('button');
    const [file, name] = dialog.querySelectorAll('input');
    const remote = dialog.querySelector('select');
    const status = dialog.querySelector('small');
    const preview = dialog.querySelector('section');
    const rows = dialog.querySelector('div');
    const base = ctx.extensionSettings.sd.comfy_url;
    const post = async (action, body) => {
        const response = await fetch('/api/sd/comfy/' + action, { method:'POST', headers:ctx.getRequestHeaders(), body:JSON.stringify(body) });
        if (!response.ok) throw Error('SillyTavern could not ' + action + '.');
        return response.json();
    };
    let version = 0, graph, fields, saving = false;
    async function run(task) {
        const ticket = ++version;
        preview.hidden = save.disabled = true;
        status.textContent = 'Loading…';
        try {
            const result = await task();
            if (ticket !== version || !dialog.open) return;
            status.textContent = '';
            if (result.list) {
                remote.replaceChildren(new Option('Select a workflow…', ''));
                for (const path of result.list) remote.add(new Option(path, path));
                if (!result.list.length) status.textContent = 'No saved workflows found.';
                return;
            }
            graph = workflowGraph(result.data);
            fields = mappings(graph);
            name.value = result.name.split('/').pop();
            rows.replaceChildren();
            for (const item of fields) {
                const node = graph[item.id];
                const label = document.createElement('label');
                label.textContent = '#' + item.id + ' ' + (node._meta?.title || node.class_type) + ' · ' + item.field;
                const choice = document.createElement('select');
                choice.className = 'text_pole';
                if (!item.existing) choice.add(new Option('Keep original', ''));
                for (const key of item.choices) choice.add(new Option('%' + key + '%', key));
                choice.value = item.suggested;
                label.append(choice);
                rows.append(label);
                item.choice = choice;
            }
            status.textContent = Object.keys(graph).length + ' nodes. Review the mappings before saving.';
            preview.hidden = save.disabled = false;
        } catch (error) {
            if (ticket === version) status.textContent = error.message;
        }
    }
    refresh.onclick = () => run(async () => {
        const paths = await comfyRead(base, 'userdata?dir=workflows&recurse=true');
        return { list: paths.map(p => p.replaceAll('\\','/')).filter(p => /\.json$/i.test(p) && !p.split('/').some(x => !x || x === '..' || x === '.')).sort() };
    });
    file.onchange = () => {
        const source = file.files[0];
        if (!source) return;
        remote.value = '';
        run(async () => ({ name:source.name, data:JSON.parse(await source.text()) }));
    };
    remote.onchange = () => {
        file.value = '';
        const path = remote.value;
        if (!path) return refresh.onclick();
        return run(async () => ({ name:path, data:await comfyRead(base, 'userdata/' + encodeURIComponent('workflows/' + path)) }));
    };
    cancel.onclick = () => dialog.close();
    dialog.oncancel = event => { if (saving) event.preventDefault(); };
    dialog.onclose = () => dialog.remove();
    save.onclick = async () => {
        if (saving) return;
        const filename = name.value.trim().replace(/\.json$/i, '') + '.json';
        if (/[\x00-\x1f<>:"/\\|?*]|^\.+json$|^(con|prn|aux|nul|com\d|lpt\d)\./i.test(filename)
            || new TextEncoder().encode(filename).length > 255) {
            status.textContent = 'Choose a valid filename.';
            return;
        }
        saving = true;
        const controls = [...dialog.querySelectorAll('button, input, select')];
        controls.forEach(control => { control.disabled = true; });
        try {
            const output = structuredClone(graph);
            for (const { id, field, choice } of fields) {
                if (choice.value) output[id].inputs[field] = '%' + choice.value + '%';
            }
            const files = await post('workflows', {});
            if (files.some(f => f.toLowerCase() === filename.toLowerCase())) {
                status.textContent = 'That workflow already exists. Choose another name.';
                return;
            }
            const names = await post('save-workflow', { file_name:filename, workflow:JSON.stringify(output, null, 2) });
            if (!names.includes(filename)) throw Error('Could not verify the saved filename.');
            select.replaceChildren(...names.map(f => new Option(f,f)));
            select.value = filename;
            select.dispatchEvent(new Event('change', { bubbles:true }));
            dialog.close();
        } catch (error) {
            status.textContent = error.message;
        } finally {
            saving = false;
            controls.forEach(control => { control.disabled = false; });
        }
    };
    document.body.append(dialog);
    dialog.showModal();
    refresh.onclick();
}
