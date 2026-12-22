const test = require('node:test');
const assert = require('node:assert/strict');
const api = import('../modules/comfy-workflows.js');

test('UI export converts links and ignores seed control widget', async () => {
    const {workflowGraph, mappings} = await api;
    const graph = workflowGraph({nodes:[
        {id:1,type:'CLIPTextEncode',widgets_values:['test']},
        {id:2,type:'KSampler',inputs:[{name:'positive',link:3}],
            widgets_values:[42,'randomize',20,6,'euler','normal',1]},
    ],links:[[3,1,0,2,0]]});
    assert.deepEqual(graph[2].inputs.positive,['1',0]);
    assert.equal(graph[2].inputs.steps,20);
    assert.equal(graph[2].inputs.cfg,6);
    assert.deepEqual(mappings(graph).filter(x=>x.suggested).map(x=>x.suggested),['prompt','seed']);
});
test('wrapped API exports retain custom loaders and placeholders', async () => {
    const {workflowGraph, mappings} = await api;
    const prompt = {1:{class_type:'Custom',inputs:{text:'%negative_prompt%',lora_name:'a'}}};
    assert.equal(workflowGraph({prompt}),prompt);
    assert.equal(mappings(prompt)[0].existing,'negative_prompt');
});
test('unknown UI nodes and missing links require an API export', async () => {
    const {workflowGraph} = await api;
    assert.throws(()=>workflowGraph({nodes:[{type:'Custom'}],links:[]}),/API format/);
    assert.throws(()=>workflowGraph({1:{class_type:'Sampler',inputs:{model:['2',0]}}}),/missing input/);
});
test('new object links and separate model loader convert without changing LoRA weights', async () => {
    const {workflowGraph} = await api;
    const graph = workflowGraph({nodes:[
        {id:1,type:'UNETLoader',widgets_values:['model','default']},
        {id:2,type:'LoraLoaderModelOnly',widgets_values:['style',0.7],inputs:[{name:'model',link:9}]},
    ],links:[{id:9,origin_id:1,origin_slot:0}]});
    assert.equal(graph[2].inputs.strength_model,0.7);
    assert.deepEqual(graph[2].inputs.model,['1',0]);
});
