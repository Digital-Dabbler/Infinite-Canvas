// Offline behavioral checks, no real browser session or upstream requests.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = path.join(__dirname,'../static');
const read = name => fs.readFileSync(path.join(root,name),'utf8');
const html = read('smart-canvas.html');
assert.ok(html.includes('data-image-toolbar-action="repair"'));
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
const source = read('js/tile-repair.js').replace('return {menu,progress,restore};','return {menu,progress,restore,rectangles};');
const ui = vm.runInNewContext(source+'; tileRepairs',context);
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
    job.blocks[3]={state:'unknown'};
    assert.match(ui.progress(node),/data-tile="check"/);
    job.status='running';
    assert.match(ui.progress(node),/data-tile="cancel"/);
    assert.equal(ui.progress({...node,images:[{}]}),'');
    console.log('Tile repair UI state checks passed');
})().catch(e=>{console.error(e);process.exitCode=1;});
