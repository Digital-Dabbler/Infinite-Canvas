// Exercise real pointer handlers with lightweight canvas and toolbar doubles.
const assert=require('node:assert/strict');
const fs=require('node:fs'), vm=require('node:vm'), path=require('node:path');
const read=name=>fs.readFileSync(path.join(__dirname,'../static/js',name),'utf8');
const window={};
const document={createElement:()=>({getContext:()=>({})})};
vm.runInNewContext(read('mask-editor.js').replace('window.MaskEditor = MaskEditor;', 'window.Session = MaskEditorSession;'),{window,document});
const ops=[],menus=[];
const stage={getBoundingClientRect:()=>({left:0,top:0,width:100,height:100}),style:{},setPointerCapture(){}};
const session=Object.assign(Object.create(window.Session.prototype),{
    stage,paint:stage,editWidth:100,editHeight:100,scale:1,brushSize:20,colorName:'red',
    activePointerId:null,mode:'mask',tool:'marquee',root:{dataset:{},querySelectorAll:()=>[]},
    cursorEl:{style:{},classList:{toggle(key,value){this.erasing=value;}}},
    closeColorMenu(){},hitColorPixel:()=>({name:'blue'}),openColorMenu:(x,y,hit)=>menus.push(hit.name),
    pushOp:op=>ops.push(op),markDirty(){},affectedColors(){},scheduleRender(){},updateHistory(){},applyStrokeSegment(){}
});
const event={pointerId:1,button:2,clientX:10,clientY:10,preventDefault(){},stopPropagation(){},stopImmediatePropagation(){}};
session.handlePointerDown(event);
assert.equal(session.root.dataset.tool,'eraser');
assert.equal(session.cursorEl.classList.erasing,true);
session.handlePointerMove({...event,clientX:60});
session.handlePointerUp(event);
assert.equal(session.brushSize,20);
assert.equal(session.root.dataset.tool,'marquee');
assert.equal(ops[0].erase,true);
assert.equal(ops[0].points.length,2);
session.mode='color';
session.tool='brush';
session.handlePointerDown(event);
session.handlePointerUp(event);
assert.deepEqual(menus,['blue']);
assert.equal(ops.length,1);
session.handlePointerDown(event);
session.handlePointerMove({...event,clientY:70});
session.handlePointerCancel(event);
assert.equal(session.root.dataset.tool,'brush');
assert.equal(ops[1].color,'blue');
assert.equal(ops[1].erase,true);
assert.equal(session.colorName,'red');
session.handlePointerDown({...event,button:0});
session.handlePointerUp(event);
assert.equal(ops[2].erase,false);
session.handleWheel({...event,ctrlKey:true,deltaY:-1});
assert.ok(session.brushSize>20);

const source=read('tile-repair.js');
const ink={...stage,width:100,height:100};
const ctx={beginPath(){},moveTo(){},lineTo(){},stroke(){}};
const local={stage,ink,ctx,loaded:true,tool:'pen',busy:false,pan:null,stroke:null,seq:0,timer:0,
    cursor:{style:{},classList:{toggle(){}}},d:{querySelectorAll:()=>[]},q:()=>({}),frame:{},band:{},
    f:{brushSize:{value:20}},clearTimeout,restoreInk(){},ready(){},changed(){},sliders(){}};
ink.parentElement=stage;
vm.runInNewContext(source.slice(source.indexOf('        stage.oncontextmenu='),source.indexOf("        q('[data-fit]')"))+
    source.slice(source.indexOf('        function showTool()'),source.indexOf('        form.oninput=e=>')),local);
ink.onpointerdown(event);
assert.equal(ctx.globalCompositeOperation,'destination-out');
ink.onlostpointercapture(event);
assert.equal(local.tool,'pen');
ink.onpointerdown({...event,button:0});
assert.equal(ctx.globalCompositeOperation,'source-over');
ink.onpointerup(event);
stage.onwheel({...event,ctrlKey:true,deltaY:-1,target:ink});
assert.ok(local.f.brushSize.value>20);
console.log('Right-button mask gestures passed');
