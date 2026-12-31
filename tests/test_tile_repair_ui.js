// Offline behavioral checks, no real browser session or upstream requests.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = path.join(__dirname,'../static');
const read = name => fs.readFileSync(path.join(root,name),'utf8');
const html = read('smart-canvas.html');
const canvasSource=read('js/smart-canvas.js');
const isRepair=vm.runInNewContext(canvasSource.slice(canvasSource.indexOf('function isRepairResultNode('),
    canvasSource.indexOf('function isSmartRunnableNode('))+';isRepairResultNode',
    {isSmartImageGenerationNode:n=>n.type==='smart-image-generation'});
const resultNode={type:'smart-image-generation'};
assert.equal(isRepair({...resultNode,repairMode:'local'}),true);
assert.equal(isRepair({...resultNode,repairMode:'tiles'}),true);
assert.equal(isRepair({...resultNode,images:[{canvasBatchId:'repair_'+'a'.repeat(32)}]}),true);
assert.equal(isRepair({...resultNode,images:[{canvasBatchId:'normal'}]}),false);
assert.match(canvasSource,/showComposer = isSmartRunnableNode\(node\) && !isRepairResultNode\(node\)/);
assert.ok(html.includes('data-image-toolbar-action="repair"'));
const toolbar = html.split('id="imageActionToolbar"')[1].split('</div>')[0];
const css = read('css/smart-canvas.css');
assert.match(read('css/tile-repair.css'),/#local-prompt\s*\{[^}]*flex:none;[^}]*min-height:140px/);
const icons = new Set();
for(const name of ['edit','remove-redraw','repair','mask','brush']){
    const button = toolbar.split('data-image-toolbar-action="'+name+'"')[1].split('</button>')[0];
    assert.match(button,/data-tool-name=.*aria-label=/);
    const icon = button.match(/<svg[^>]*stroke="currentColor"[^>]*>.*?<\/svg>/s)[0];
    icons.add(icon);
    if(name==='edit') assert.doesNotMatch(button,/<span/);
    assert.doesNotMatch(button,/<span[^>]*>[^<]+<\/span>/);
}
assert.equal(icons.size,5);
assert.equal(toolbar.match(/data-tool-name=/g).length,14);
assert.match(css,/\.icons-only button > span:not\(\[aria-hidden\]\)/);
assert.match(read('js/smart-canvas.js'),/setTimeout\(show,300\)/);
assert.match(toolbar,/data-image-toolbar-action="edit"[^]*?<\/button>\s*<span class="image-action-divider image-edit-divider"/);
assert.match(css,/button\[hidden\] \+ \.image-edit-divider \{ display:none/);
assert.match(css,/\.image-action-toolbar \{[^}]*width:max-content;[^}]*max-width:[^;]*100vw[^;]*28px/);
assert.ok(html.indexOf('/static/js/tile-repair.js') < html.indexOf('/static/js/smart-canvas.js'));
const handlers = {};
const plan = {original:[4460,2496],size:[2736,1532],tile:[1024,1024],count:6,xs:[0,896,1712],ys:[0,508]};
let job = {id:'repair_1',status:'failed',plan,blocks:Array.from({length:6},()=>({state:'done',url:'/assets/out.png'}))};
const context = {
    document:{addEventListener(name,fn){handlers[name]=fn;},querySelector(){return null;}},
    CSS:{escape:String},nodes:[{id:'target'}],canvasId:'canvas',selectionScaleRoleAllowed:()=>true,
    escapeAttr:String,tr:String,console,AbortSignal,
    fetch:async ()=>({ok:true,json:async()=>({target:job})})
};
const source = read('js/tile-repair.js').replace('return {menu,progress,restore};',
    'return {menu,progress,restore,rectangles,modelGroups,pickerHtml,initialModel,remember,previous,memoryKey,generationButtons,gridValues,savedGrid,summary,maskBounds,availableLocalModels,versionButtons,localControls,zoomOffset};');
const ui = vm.runInNewContext(source+'; tileRepairs',context);
{
    const presetScript='/static/js/repair-prompt-presets.js';
    assert.ok(html.includes(presetScript) && html.indexOf(presetScript)<html.indexOf('/static/js/tile-repair.js'));
    const translations={}, window={StudioI18n:{register:dict=>Object.assign(translations,dict)}};
    vm.runInNewContext(read('js/i18n/smart-canvas.js'),{window});
    vm.runInNewContext(read('js/repair-prompt-presets.js'),{window});
    const section={};
    const menu={style:{},offsetHeight:125,offsetWidth:250,querySelector:()=>section,setAttribute(){},close(){}};
    const env={...context,window,Event,escapeHtml:String,innerWidth:900,innerHeight:600,menu,
        tr:key=>translations[key].zh};
    const api=vm.runInNewContext(source.replace('return {menu,progress,restore,rectangles',
        'return {bindPrompts,promptChoices,presetRows,visiblePresets,editPreset,menu,progress,restore,rectangles').replace('function dialog(css, html){',
        'function dialog(css, html){return globalThis.menu;')+'; tileRepairs',env);
    const fields={presetName:{},description:{},scope:{},prompt:{}};
    section.elements=fields;
    section.querySelector=()=>({});
    api.editPreset(null,'current prompt',()=>{});
    assert.equal(fields.prompt.value,'current prompt');
    assert.equal(fields.scope.value,'all');
    const expected=`重绘图片，改为Playrix休闲卡通游戏美术风格。
柔和漫射天光，无明确的主光方向与投影方向。羽化弥散软阴影，阴影短且软、贴近物体底部与接触面。微弱哑光高光，亮部柔和不过曝，体积感靠平缓柔和的明暗渐变表现。无噪干净渲染。`;
    for(const mode of ['local','tiles']){
        const choices=api.promptChoices(mode);
        const custom=['all','local','tiles'].map(scope=>({scope,id:scope,name:scope,description:'',prompt:scope}));
        const visible=api.visiblePresets(mode,custom);
        assert.deepEqual(Array.from(visible.filter(p=>p.id),p=>p.id),['all',mode]);
        assert.doesNotMatch(api.presetRows(visible,'',false),/data-new|data-edit/);
        const manager=api.presetRows(visible,'',true);
        assert.match(manager,/data-new/);
        assert.equal((manager.match(/data-edit=/g)||[]).length,2);
        assert.doesNotMatch(api.presetRows(choices,'',true),/data-edit/);
        const playrix=choices.findIndex(item=>item.prompt===expected);
        assert.ok(playrix>0);
        const trigger={getBoundingClientRect:()=>({right:850,top:500,bottom:525})},reset={};
        let updates=0;
        const prompt={value:'custom',setSelectionRange(){},dispatchEvent(e){
            assert.equal(e.type,'input');assert.ok(e.bubbles);updates++;
        }};
        api.bindPrompts({elements:{prompt},querySelector:key=>key==='[data-presets]'?trigger:reset},mode);
        assert.equal(prompt.value,'custom');
        trigger.onclick();
        section.onclick({target:{closest:()=>({dataset:{choice:String(playrix)}})}});
        assert.equal(prompt.value,expected);
        prompt.value+=' edits';
        reset.onclick();
        assert.equal(prompt.value,translations['smart.repair.'+(mode==='local'?'localPrompt':'default')].zh);
        assert.equal(updates,2);
    }
}
assert.ok(source.includes('class="tile-tolerance">${check(\'tolerance\')}<small>${t(\'toleranceHint\')}</small>'));
const modes=source.split('class="tile-modes"')[1].split('</div>')[0];
assert.equal(modes.match(/role="tab"/g).length,2);
assert.match(modes,/aria-selected="true" aria-controls="tile-grid-panel"/);
assert.match(modes,/aria-selected="false" disabled>[\s\S]*t\('freeMode'\)[\s\S]*t\('comingSoon'\)/);
assert.ok(source.includes("d.querySelector('[data-tile-close]').onclick"));
const store = new Map();
const configured = {
    runninghub:['gpt-image-2.5/image-to-image','gpt-image-2.5/text-to-image','nano-banana-pro/image-to-image'],
    modelscope:['Qwen-Edit','unsupported'],
    disabled:['skip']
};
Object.assign(context,{
    window:{RhModelNames:require('../static/js/rh-model-names.js')},escapeHtml:String,
    apiProviders:[{id:'modelscope'},{id:'runninghub',name:'RunningHub'},{id:'disabled',enabled:false}],
    providerImageModels:id=>configured[id],
    imageModelInputSupport:(id,m)=>({acceptsReference:m!=='unsupported'}),
    imageModelCapabilityFor:()=>null,
    currentApiUserId:'u',currentApiProfileId:'p',
    localStorage:{getItem:k=>store.get(k),setItem:(k,v)=>store.set(k,v)}
});
const groups=ui.modelGroups();
assert.equal(store.size,0);
assert.match(source,/localEditor\(source\)/);
assert.doesNotMatch(source,/inspect_local|inspectRepair|debugHistory|altKey/);
assert.equal(ui.availableLocalModels().length,0);
const ids=['2.5','2.6'].flatMap(v=>['sunburst','flare'].map(k=>`gpt-image-${v}/${k}/image-to-image/stable-token`));
const before=configured.runninghub;
configured.runninghub=[...ids].reverse().concat(['gpt-image-2.5/sunburst/image-to-image/economy','nano banana 3/image edit/stable-token']);
const nano='nano banana 3/image edit/stable-token';
assert.deepEqual(Array.from(ui.availableLocalModels()),[nano]);
const nanoEconomy='Nano Banana 3 Edit Economy';
configured.runninghub.push(nanoEconomy);
const versions=Array.from(ui.availableLocalModels());
assert.deepEqual(versions,[nano,nanoEconomy]);
assert.ok(ui.versionButtons(versions,{model:nanoEconomy}).includes('value="'+nano+'" checked'));
assert.ok(ui.versionButtons(versions,{model:nanoEconomy,standardDefault:true}).includes('value="'+nanoEconomy+'" checked'));
assert.ok(ui.versionButtons([nanoEconomy],{}).includes('value="'+nanoEconomy+'" checked'));
configured.runninghub.pop();
const defaults=ui.localControls({model:ids[0],resolution:'2k',aspect_ratio:'2:1'});
for(const v of ['auto','1K','medium']) assert.ok(defaults.includes('value="'+v+'" checked'));
for(const v of ['1:4','4:1','1:8','8:1','8K']) assert.ok(defaults.includes('value="'+v+'"'));
const remembered=ui.localControls({model:nano,resolution:'8K',thinking_level:'high',aspect_ratio:'4:3'});
for(const v of ['8K','high','4:3']) assert.ok(remembered.includes('value="'+v+'" checked'));
configured.runninghub=before;
const pixels=new Uint8Array(4*6*4);
assert.equal(ui.maskBounds(pixels,4,6),null);
pixels[7]=128; pixels[95]=255;
assert.deepEqual([...ui.maskBounds(pixels,4,6)],[1,0,4,6]);
assert.equal(groups.length,2);
const models=groups.flatMap(g=>g.entries.flatMap(f=>f.items));
models.forEach((m,i)=>m.index=i);
assert.equal(models.length,3);
const saved={provider_id:'runninghub',model:configured.runninghub[0],count:'6',columns:'3',
    aspect_ratio:'3:4',resolution:'1.5K',percent:'20',grid:false,shade:true,prompt:'repair'};
assert.deepEqual({...ui.savedGrid(null)},{columns:3,rows:2,count:6});
assert.deepEqual({...ui.savedGrid(saved)},{columns:3,rows:2,count:6});
assert.deepEqual({...ui.savedGrid({...saved,columns:'0'})},{columns:0,rows:0,count:6});
assert.deepEqual({...ui.savedGrid({columns:'2',rows:'3'})},{columns:2,rows:3,count:6});
assert.equal(ui.gridValues(8,8).count,64);
for(const [cols,rows] of [[1,1],[0,3],[8,9],[2.5,2],[2,NaN]]) assert.equal(ui.gridValues(cols,rows),null);
assert.doesNotMatch(source,/name="count"|f\.count\b/);
assert.ok(source.indexOf("heading(1,'setup')") < source.indexOf("heading(2,'perTile')"));
assert.ok(source.indexOf("heading(2,'perTile')") < source.indexOf('id="tile-model-label"'));
const details=ui.summary({...plan,padded:[4464,2511],tile:[2480,1395],xs:[0,1984],ys:[0,1116],ratio:'16:9'},'1K');
assert.equal(details.split('4460 × 2496').length-1,1);
assert.equal(details.split('<div>').length-1,2);
assert.match(details,/role="tooltip"/);
assert.doesNotMatch(ui.summary({...plan,padded:plan.original,ratio:'auto'},'1K'),/tile-padding-info|tooltip/);
assert.doesNotMatch(source,/heading\(3,'summary'\)/);
for(const text of ['4460 × 2496','2480 × 1395','496 px','279 px','16:9 · 1K','4464 × 2511']) assert.ok(details.includes(text));
assert.doesNotMatch(source,/f\.(budget|custom|restore|autoOverlap)\b/);
assert.match(source,/overlap_percent:\+f.percent.value/);
assert.equal(ui.generationButtons('ratio',[],'auto'),'');
assert.match(ui.generationButtons('ratio',['auto','3:4'],'auto'),/value="auto" checked/);
assert.match(ui.generationButtons('resolution',['1K','1.5K','2K'],'1.5K'),/value="1.5K" checked/);
assert.doesNotMatch(source,/f\.(width|height)\.value/);
const selected=ui.initialModel(models,saved);
const options=ui.pickerHtml(groups,selected);
assert.equal((options.match(/<details open>/g)||[]).length,2);
assert.match(options,/GPT Image/);
assert.match(options,/Nano Banana/);
assert.doesNotMatch(options,/text-to-image|unsupported/);
assert.match(options,/aria-pressed="true"/);
const search=ui.pickerHtml(groups,selected,'NANO');
assert.doesNotMatch(search,/GPT Image|Qwen/);
assert.equal((search.match(/<details open>/g)||[]).length,2);
assert.equal(ui.pickerHtml(groups,selected,'nothing matches'),'');
assert.equal(ui.initialModel(models,{...saved,model:'gone'}),null);
context.settings=saved;
assert.equal(ui.initialModel(models,null),selected);
const economy='gpt-image-2.5/sunburst/image-to-image/economy';
configured.runninghub.push(economy);
configured.modelscope.push(economy);
const withEconomy=ui.modelGroups();
const choices=withEconomy.flatMap(g=>g.entries.flatMap(f=>f.items));
const first=ui.initialModel(choices,null);
assert.equal(first.provider_id,'runninghub');
assert.equal(first.model,economy);
assert.equal(ui.initialModel(choices,saved).model,saved.model);
assert.equal(ui.pickerHtml(withEconomy,first).match(/class="tile-recommended"/g).length,1);
let prompts;
vm.runInNewContext(read('js/i18n/smart-canvas.js'),{window:{StudioI18n:{register:dict=>{prompts=dict['smart.repair.default'];}}}});
assert.match(prompts.zh,/重影、错位/);
assert.match(prompts.zh,/局部切片/);
assert.match(prompts.en,/Ghosting/);
for(const prompt of ['保持原图构图、物体位置、色彩和风格，修复模糊、破损和错误细节，保持边缘连续。',
    'Preserve the composition, positions, colors and style. Restore blurred or damaged details and keep edges continuous.']){
    ui.remember(ui.memoryKey(),{...saved,prompt});
    const restored=ui.previous(ui.memoryKey());
    assert.equal(restored.prompt,undefined);
    assert.equal(restored.model,saved.model);
}
ui.remember(ui.memoryKey(),saved);
assert.deepEqual({...ui.previous(ui.memoryKey())},saved);
context.currentApiProfileId='other';
assert.equal(ui.previous(ui.memoryKey()),null);
context.currentApiProfileId='p';
context.currentApiUserId='other';
assert.equal(ui.previous(ui.memoryKey()),null);
context.currentApiUserId='';
ui.remember(ui.memoryKey(),saved);
assert.equal(store.size,1);
assert.equal((ui.rectangles(plan,true,false).match(/tile-outline/g)||[]).length,6);
assert.equal((ui.rectangles(plan,false,true).match(/tile-shade/g)||[]).length,3);
assert.equal(ui.rectangles(plan,false,false),'');
(async()=>{
    const node=context.nodes[0];
    assert.equal(ui.progress(node),'');
    await ui.restore();
    assert.match(ui.progress(node),/data-tile="combine"/);
    job.blocks[3]={state:'failed'};
    assert.match(ui.progress(node),/data-tile="again"/);
    assert.match(ui.progress(node),/5\/6/);
    job.blocks[3]={state:'mismatch',actual:[1040,1024],deviation:.015625};
    assert.doesNotMatch(ui.progress(node),/data-tile="accept"/);
    job.tolerance=true;
    assert.match(ui.progress(node),/data-tile="accept"/);
    job.blocks[3]={state:'unknown'};
    job.can_check=false;
    assert.doesNotMatch(ui.progress(node),/data-tile="check"/);
    assert.match(ui.progress(node),/noTaskId/);
    job.can_check=true;
    assert.match(ui.progress(node),/data-tile="check"/);
    job.status='running';
    assert.match(ui.progress(node),/data-tile="cancel"/);
    assert.equal(ui.progress({...node,images:[{}]}),'');
    for(const factor of [.25,1,2,8,64]){
        const pointer=135, center=280, viewportCenter=330, width=420;
        const moved=viewportCenter+ui.zoomOffset(pointer,center,viewportCenter,factor);
        assert.equal((pointer-moved)/(width*factor),(pointer-center)/width);
    }
    const window={};
    const document={createElement:()=>({getContext(){return {putImageData:p=>{this.pixels=p.data;}};}})};
    vm.runInNewContext(read('js/mask-editor.js'),{window,document});
    const ring=new Uint8ClampedArray(5*5*4);
    for(const i of [6,7,8,11,13,16,17,18]) ring[i*4+3]=255;
    const layer={width:5,height:5,getContext:()=>({
        getImageData:()=>({data:ring}),createImageData:()=>({data:new Uint8ClampedArray(ring.length)})
    })};
    const center=()=>window.MaskEditor.fillHolesInLayer(layer,[255,57,78]).pixels[12*4+3];
    assert.equal(center(),255);
    assert.equal(ring[12*4+3],0);
    ring[7*4+3]=0;
    assert.equal(center(),0);
    const fetch=async url=>({ok:true,json:async()=>({estimate:url.includes('res=1K')
        ? {amount:.02,currency:'USD',source:'official',confidence:'low'} : {confidence:'unknown'}})});
    vm.runInNewContext(read('js/price-badge.js'),{window,fetch,URLSearchParams});
    const quote=window.RHPriceBadge.imageBatch;
    const spec={id:'Nano Banana 3 Edit Economy',res:'1K'};
    assert.equal((await quote(spec,1)).label,'≈$0.02');
    assert.equal((await quote(spec,6)).label,'≈$0.12');
    assert.match((await quote(spec,6)).title,/0.02 × 6/);
    assert.equal(await quote({...spec,res:'auto'},1),null);
    console.log('Tile repair UI state checks passed');
})().catch(e=>{console.error(e);process.exitCode=1;});
