const test = require('node:test');
const assert = require('node:assert/strict');
const api = import('../modules/comfy-loras.js');
const graph = {
  1: { class_type:'CheckpointLoaderSimple', inputs:{} },
  2: { class_type:'LoraLoader', inputs:{model:['1',0],clip:['1',1],lora_name:'a.safetensors',strength_model:0.8,strength_clip:0.6} },
  3: { class_type:'KSampler', inputs:{model:['2',0]} },
  4: { class_type:'CLIPTextEncode', inputs:{clip:['2',1]} },
  5: { class_type:'VAEDecode', inputs:{vae:['1',2]} },
};
const extra = { name:'b.safetensors', enabled:true, model:1, clip:0.4 };
test('separate UNet and CLIP automatically chain model-only LoRAs', async () => {
    const { inspect, applyLoras } = await api;
    const split = {
        62: { class_type:'CLIPLoader', inputs:{} },
        66: { class_type:'UNETLoader', inputs:{} },
        67: { class_type:'CLIPTextEncode', inputs:{clip:['62',0]} },
        69: { class_type:'ModelSamplingAuraFlow', inputs:{model:['66',0]} },
    };
    assert.equal(inspect(split).auto, '66');
    const result = applyLoras(split,{edits:{},extra:[extra,{...extra,name:'second'}]});
    assert.equal(inspect(result).auto, '2');
    assert.equal(result[1].class_type,'LoraLoaderModelOnly');
    assert.deepEqual(result[1].inputs,{model:['66',0],lora_name:extra.name,strength_model:1});
    assert.deepEqual(result[2].inputs.model,['1',0]);
    assert.deepEqual(result[69].inputs.model,['2',0]);
    assert.deepEqual(result[67],split[67]);
    result[2].class_type = 'LoraLoader';
    result[2].inputs.clip = ['62',0];
    assert.equal(inspect(result).auto,'2');
});
test('chain additions preserve original graph, VAE and CLIP paths', async () => {
    const { applyLoras } = await api;
    const result = applyLoras(graph, { edits:{}, extra:[extra, extra, {...extra,name:'c'}] });
    assert.deepEqual(result[3].inputs.model,['7',0]);
    assert.deepEqual(result[4].inputs.clip,['7',1]);
    assert.deepEqual(result[7].inputs.model,['6',0]);
    assert.deepEqual(result[6].inputs.clip,['2',1]);
    assert.deepEqual(result[5],graph[5]);
    assert.deepEqual(graph[3].inputs.model,['2',0]);
});
test('disabled or duplicate extras leave workflow unchanged', async () => {
    const { applyLoras } = await api;
    assert.equal(applyLoras(graph,{ edits:{},extra:[{...extra,enabled:false},{...extra,name:'a.safetensors'}]}),graph);
});
test('ambiguous pipelines require explicit target', async () => {
    const { applyLoras } = await api;
    const multi = {...graph, 8: graph[1]};
    assert.throws(()=>applyLoras(multi,{ edits:{},extra:[extra]}), /insertion point/);
    assert.deepEqual(applyLoras(multi,{ edits:{},target:'2',extra:[extra]})[8],graph[1]);
});
test('workflow edits are scoped by node, type and filename', async () => {
    const { applyLoras } = await api;
    const edit = { enabled:true,model:0.3,clip:0.2 };
    const profile = { edits:{ [JSON.stringify(['2','LoraLoader','a.safetensors'])]:edit },extra:[] };
    assert.equal(applyLoras(graph,profile)[2].inputs.strength_clip,0.2);
    edit.enabled = false;
    assert.equal(applyLoras(graph,profile)[2].inputs.strength_model,0);
    const other = structuredClone(graph);
    other[2].inputs.lora_name = 'different';
    assert.equal(applyLoras(other,profile),other);
});
