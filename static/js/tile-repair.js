/* global canvasId, nodes, canvas, tr, apiProviders, settings */
const tileRepairs = (() => {
    const jobs = new Map();
    const t = key => tr('smart.repair.' + key);
    const endpoint = '/api/canvas-tile-repairs';
    async function api(path, data){
        const response = await fetch(endpoint + path, {
            signal:AbortSignal.timeout(45000),
            ...(data ? {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(data)} : {})
        });
        if(!response.ok){
            const detail = (await response.json().catch(()=>({}))).detail;
            if(detail==='empty_tile') throw Error(t('emptyTile'));
            throw Error(response.status === 409 ? t('changed') : response.status === 422 ? t(data?.region?'localInvalid':'invalid')
                : typeof detail === 'string' ? detail : t('fail'));
        }
        return response.json();
    }

    function dialog(css, html){
        const d = document.createElement('dialog');
        d.className = 'tile-dialog ' + css;
        d.innerHTML = html;
        d.addEventListener('close', ()=>d.remove());
        d.addEventListener('click', e=>{ if(e.target === d) d.close(); });
        ['keydown','pointerdown','mousedown','wheel'].forEach(name=>d.addEventListener(name,e=>e.stopPropagation()));
        document.body.append(d);
        d.showModal();
        return d;
    }

    function menu(button){
        const source = currentImageToolbarTarget();
        if(!source || !selectionScaleRoleAllowed()) return;
        const d = dialog('tile-menu', `<section><button>${t('tiles')}</button><button>${t('local')}</button></section>`);
        const r = button.getBoundingClientRect();
        d.style.left = Math.max(4, Math.min(innerWidth-d.offsetWidth-6, r.left)) + 'px';
        d.style.top = (innerHeight-r.bottom > d.offsetHeight+8 ? r.bottom+6 : Math.max(4,r.top-d.offsetHeight-6))+'px';
        d.querySelector('button').onclick = ()=>{ d.close(); editor(source); };
        d.querySelector('button:last-child').onclick = ()=>{ d.close(); localEditor(source); };
    }

    function rectangles(p, grid, shade){
        const [w,h] = p.padded || p.size, [tw,th] = p.tile;
        const rect = (x,y,a,b,label='') => `<span class="${label ? 'tile-outline':'tile-shade'}" ${label?`role="button" tabindex="0" data-block="${label-1}" title="${t('inspect')}"`:''} style="left:${100*x/w}%;top:${100*y/h}%;width:${100*Math.min(w,a)/w}%;height:${100*Math.min(h,b)/h}%">${label}</span>`;
        const parts = [];
        if(shade){
            p.xs.slice(1).forEach((x,i)=>parts.push(rect(x,0,p.xs[i]+tw-x,h)));
            p.ys.slice(1).forEach((y,i)=>parts.push(rect(0,y,w,p.ys[i]+th-y)));
        }
        if(grid) p.ys.forEach((y,r)=>p.xs.forEach((x,c)=>parts.push(rect(x,y,tw,th,r*p.xs.length+c+1))));
        return parts.join('');
    }

    function showCrop(img,plan,index){
        if(!img.naturalWidth) return;
        const [x,y,w,h]=plan.boxes[index];
        const d=dialog('tile-crop',`<section><header>${index+1} · ${w} × ${h} <button type="button">${t('close')}</button></header><canvas></canvas></section>`);
        d.querySelector('button').onclick=()=>d.close();
        const canvas=d.querySelector('canvas');
        const scale=Math.min(1,1600/Math.max(w,h));
        canvas.width=Math.round(w*scale);
        canvas.height=Math.round(h*scale);
        const ctx=canvas.getContext('2d');
        ctx.scale(canvas.width/w,canvas.height/h);
        // Extend the same edge pixels as the server, including padded corners.
        function bands(pos,n,limit){
            const lo=Math.max(0,-pos), hi=Math.min(n,limit-pos);
            return [[0,1,0,lo],[pos+lo,hi-lo,lo,hi-lo],[limit-1,1,hi,n-hi]].filter(b=>b[3]>0);
        }
        for(const [sx,sw,dx,dw] of bands(x,w,img.naturalWidth)){
            for(const [sy,sh,dy,dh] of bands(y,h,img.naturalHeight)){
                ctx.drawImage(img,sx,sy,sw,sh,dx,dy,dw,dh);
            }
        }
    }

    function memoryKey(){
        return currentApiUserId && currentApiProfileId
            ? 'smart.tileRepair.v1.'+JSON.stringify([currentApiUserId,currentApiProfileId]) : '';
    }
    function previous(key){
        try {
            const saved=key && JSON.parse(localStorage.getItem(key)) || null;
            // Older snapshots stored the default alongside user-written prompts.
            if(saved && [
                '保持原图构图、物体位置、色彩和风格，修复模糊、破损和错误细节，保持边缘连续。',
                'Preserve the composition, positions, colors and style. Restore blurred or damaged details and keep edges continuous.'
            ].includes(saved.prompt)) delete saved.prompt;
            return saved;
        }
        catch { return null; }
    }
    function remember(key, values){
        if(!key) return;
        try { localStorage.setItem(key,JSON.stringify(values)); }
        catch { toast(t('storageFailed')); }
    }
    function modelGroups(){
        const groups=[];
        for(const provider of apiProviders){
            if(provider.enabled===false) continue;
            const ids=providerImageModels(provider.id).filter(model=>{
                if(!imageModelInputSupport(provider.id,model).acceptsReference) return false;
                const fields=imageModelCapabilityFor(provider.id,model)?.fields || [];
                return fields.filter(v=>v.type==='IMAGE' && v.required).length<=1
                    && !fields.some(v=>v.required && ['VIDEO','AUDIO'].includes(v.type));
            });
            const names=provider.model_names || {};
            const families=provider.id.toLowerCase()==='runninghub'
                ? window.RhModelNames.compatibleGroups(ids,names,true)
                : [{familyLabel:'',items:ids.map(id=>({id,label:names[id] || id}))}];
            const label=provider.name || provider.id;
            const entries=families.map(family=>({
                label:family.familyLabel,
                items:family.items.map(info=>({
                    provider_id:provider.id,model:info.id,label:info.label,platform:label,
                    search:[provider.id,label,family.familyLabel,info.id,info.label,info.taskLabel].join(' ').toLowerCase()
                }))
            }));
            if(entries.some(f=>f.items.length)) groups.push({label,entries});
        }
        return groups;
    }
    function recommendedModel(m){
        return m.provider_id.toLowerCase()==='runninghub' && m.model==='gpt-image-2.5/sunburst/image-to-image/economy';
    }
    function initialModel(models,saved){
        const recommended=!saved && models.find(recommendedModel);
        if(recommended) return recommended;
        const wanted=saved || settings;
        return models.find(m=>m.provider_id===wanted.provider_id && m.model===wanted.model)
            || (saved ? null : models[0]);
    }
    function pickerHtml(groups,selected,filter=''){
        const query=filter.trim().toLowerCase();
        function section(label,items,content){
            if(!items.length) return '';
            if(!label) return content;
            return `<details ${query || items.includes(selected) ? 'open':''}><summary>${escapeHtml(label)}<small>${items.length}</small></summary>${content}</details>`;
        }
        return groups.map(group=>{
            const matches=[];
            const families=group.entries.map(f=>{
                const items=f.items.filter(m=>m.search.includes(query));
                matches.push(...items);
                return section(f.label,items,items.map(m=>{
                    const badge=recommendedModel(m) ? `<span class="tile-recommended" title="${escapeAttr(tr('smart.recommended'))}">${t('badge')}</span>` : '';
                    return `<button type="button" data-index="${m.index}" aria-pressed="${m===selected}" title="${escapeAttr(m.model)}">${badge}${escapeHtml(m.label)}</button>`;
                }).join(''));
            }).join('');
            return section(group.label,matches,families);
        }).join('');
    }
    function openPicker(trigger,groups,selected,choose){
        const d=dialog('tile-picker',`<section>
            <header><input type="search" autofocus autocomplete="off" aria-label="${t('search')}" placeholder="${t('search')}">
            <button type="button" aria-label="${t('close')}">×</button></header>
            <div class="tile-options"></div></section>`);
        d.setAttribute('aria-label',t('model'));
        const box=d.querySelector('.tile-options'), search=d.querySelector('input');
        d.querySelector('button').onclick=()=>d.close();
        const draw=()=>{box.innerHTML=pickerHtml(groups,selected,search.value) || `<p>${t('noMatches')}</p>`;};
        draw();
        const rect=trigger.getBoundingClientRect();
        d.style.left=Math.max(8,Math.min(innerWidth-d.offsetWidth-8,rect.right-d.offsetWidth))+'px';
        d.style.top=Math.max(8,Math.min(innerHeight-d.offsetHeight-8,rect.bottom+5))+'px';
        box.querySelector('[aria-pressed="true"]')?.scrollIntoView({block:'nearest'});
        search.oninput=()=>{draw();box.scrollTop=0;};
        box.onclick=e=>{
            const option=e.target.closest('button[data-index]');
            if(option){choose(Number(option.dataset.index));d.close();}
        };
    }
    function generationButtons(name,options,value){
        if(!options.length) return '';
        const buttons=options.map(v=>{
            const ratio=name==='ratio' && /^\d+:\d+$/.test(v);
            const [w,h]=ratio?v.split(':').map(Number):[1,1];
            const scale=18/Math.max(w,h);
            const shape=ratio ? `<i aria-hidden="true" style="width:${w*scale}px;height:${h*scale}px"></i>` : '';
            return `<label><input type="radio" name="${name}" value="${escapeAttr(v)}" ${v===value?'checked':''}>
                <span>${shape}${v==='auto'?t('auto'):name==='thinking_level'?t(v):escapeHtml(v)}</span></label>`;
        });
        return `<fieldset><legend>${t(name)}</legend><div>${buttons.join('')}</div></fieldset>`;
    }
    function gridValues(columns,rows){
        const count=columns*rows;
        if(!Number.isInteger(columns)||!Number.isInteger(rows)||columns<1||rows<1||count<2||count>64) return null;
        return {columns,rows,count};
    }
    function savedGrid(saved){
        const columns=Number(saved?.columns), count=Number(saved?.count);
        const exact=gridValues(columns,Number(saved?.rows) || count/columns);
        if(exact) return exact;
        // Older Auto selections stored the count only. Let the server recover the layout once.
        if(columns===0 && Number.isInteger(count) && count>=2 && count<=64) return {columns:0,rows:0,count};
        return gridValues(3,2);
    }
    function summary(p,tier){
        const overlaps=(axis,len)=>[...new Set(axis.slice(1).map((v,i)=>len+axis[i]-v))].join('/') || '0';
        const metric=(key,value)=>`<span>${t(key)} <b>${escapeHtml(value)}</b></span>`;
        const spec=[p.ratio==='auto'?t('auto'):p.ratio,tier].filter(Boolean).join(' · ');
        const padding=p.padded.some((v,i)=>v!==p.original[i]);
        return `<div>${metric('orig',p.original.join(' × '))}${metric('tileSize',p.tile.join(' × '))}
            <b>${escapeHtml(spec)}</b></div>
            <div>${metric('horizontal',overlaps(p.xs,p.tile[0])+' px')}${metric('vertical',overlaps(p.ys,p.tile[1])+' px')}
            ${padding?`<span class="tile-padding-info"><button type="button" aria-describedby="tile-padding-tip">ⓘ ${t('paddingInfo')}</button>
            <span role="tooltip" id="tile-padding-tip">${t('padding')} ${p.padded.join(' × ')}</span></span>`:''}</div>`;
    }
    const nanoEdit='nano banana 3/image edit/stable-token';
    const nanoEconomy='Nano Banana 3 Edit Economy';
    const nanoVersions=[nanoEdit,nanoEconomy];
    function availableLocalModels(){
        if(!apiProviders.some(p=>p.id==='runninghub' && p.enabled!==false)) return [];
        const enabled=providerImageModels('runninghub');
        return nanoVersions.filter(id=>enabled.includes(id));
    }
    function versionButtons(models,saved){
        const selected=saved.standardDefault && models.includes(saved.model)?saved.model:models[0];
        return models.map(id=>`<label><input type="radio" name="versionModel" value="${escapeAttr(id)}" ${id===selected?'checked':''}>
            <span>${t(id===nanoEconomy?'economy':'standard')}${id===nanoEdit?`<b class="tile-recommended" title="${escapeAttr(tr('smart.recommended'))}">${t('badge')}</b>`:''}</span></label>`).join('');
    }
    function localControls(saved){
        const ratios=['auto','1:1','4:3','3:4','3:2','2:3','16:9','9:16','4:5','5:4','21:9','1:4','4:1','1:8','8:1'];
        const tiers=['1K','2K','4K','8K'], levels=['minimal','medium','high'];
        return generationButtons('ratio',ratios,ratios.includes(saved.aspect_ratio)?saved.aspect_ratio:'auto')
            +generationButtons('resolution',tiers,nanoVersions.includes(saved.model) && tiers.includes(saved.resolution)?saved.resolution:'1K')
            +generationButtons('thinking_level',levels,levels.includes(saved.thinking_level)?saved.thinking_level:'medium');
    }
    function maskBounds(data,w,h){
        let l=w,r=0,t=h,b=0;
        for(let y=0,k=3;y<h;y++){
            for(let x=0;x<w;x++,k+=4){
                if(data[k]<128) continue;
                l=Math.min(l,x); r=Math.max(r,x+1); t=Math.min(t,y); b=y+1;
            }
        }
        return r?[l,t,r,b]:null;
    }
    // Offset from viewport center, keeping the source pixel under the pointer.
    function zoomOffset(pointer,center,viewportCenter,factor){
        return pointer+(center-pointer)*factor-viewportCenter;
    }
    function promptActions(){
        return `<span class="repair-prompt-actions">
            <button type="button" data-presets aria-haspopup="dialog">${t('presets')} <span aria-hidden="true">▾</span></button>
            <button type="button" data-reset-prompt title="${t('resetPrompt')}" aria-label="${t('resetPrompt')}">
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 4v6h6M3.5 10a9 9 0 1 1 2 8"/></svg>
            </button></span>`;
    }
    function promptChoices(mode){
        const lang=window.StudioI18n?.lang?.()==='en'?'en':'zh';
        const text=value=>value?.[lang] || value?.zh || '';
        const choices=[{name:t('general'),description:t('generalHint'),prompt:t(mode==='local'?'localPrompt':'default')}];
        for(const item of window.repairPromptPresets || []){
            const prompt=item[mode] ?? item.prompt;
            if(prompt?.trim()) choices.push({name:text(item.name),description:text(item.description),prompt});
        }
        return choices;
    }
    function bindPrompts(form,mode){
        const field=form.elements.prompt, trigger=form.querySelector('[data-presets]');
        function apply(prompt){
            field.value=prompt;
            field.setSelectionRange(0,0);
            field.scrollTop=0;
            field.dispatchEvent(new Event('input',{bubbles:true}));
        }
        form.querySelector('[data-reset-prompt]').onclick=()=>apply(promptChoices(mode)[0].prompt);
        trigger.onclick=()=>openPromptMenu(trigger,mode,field.value,apply);
    }
    async function presetRequest(method='GET',item=null,data=null){
        const path=item?'/'+encodeURIComponent(item.id)+'?revision='+encodeURIComponent(item.revision):'';
        const response=await fetch('/api/repair-prompt-presets'+path,{
            method,cache:'no-store',signal:AbortSignal.timeout(12000),
            ...(data?{headers:{'Content-Type':'application/json'},body:JSON.stringify(data)}:{})
        });
        if(!response.ok) throw Error(t(response.status===409?'presetChanged':response.status===422?'presetInvalid':'presetError'));
        return response.json();
    }
    function visiblePresets(mode,items){
        return promptChoices(mode).concat(items.filter(p=>p.scope==='all'||p.scope===mode));
    }
    function presetRows(choices,current,admin){
        return choices.map((item,index)=>`<div class="preset-row">
            <button type="button" data-choice="${index}" aria-pressed="${current===item.prompt}">
                ${escapeHtml(item.name)}<small>${escapeHtml(item.description)}</small></button>
            ${admin && item.id?`<button type="button" data-edit="${index}">${t('presetEdit')}</button>`:''}
        </div>`).join('')+(admin?`<button type="button" data-new>＋ ${t('presetNew')}</button>`:'');
    }
    async function openPromptMenu(trigger,mode,current,apply){
        const menu=dialog('tile-menu repair-presets','<section></section>');
        menu.setAttribute('aria-label',t('presets'));
        const section=menu.querySelector('section');
        let choices,admin=false;
        function render(data={},status=''){
            admin=data.can_manage===true;
            choices=visiblePresets(mode,data.items || []);
            section.innerHTML=presetRows(choices,current,admin)+(status?`<small role="status">${status}</small>`:'');
            const rect=trigger.getBoundingClientRect();
            const top=rect.bottom+6+menu.offsetHeight<=innerHeight-8?rect.bottom+6:rect.top-menu.offsetHeight-6;
            menu.style.left=Math.max(8,Math.min(innerWidth-menu.offsetWidth-8,rect.right-menu.offsetWidth))+'px';
            menu.style.top=Math.max(8,top)+'px';
        }
        render({},t('wait'));
        section.onclick=e=>{
            const option=e.target.closest('button');
            if(!option) return;
            const {choice,edit}=option.dataset;
            if(choice!==undefined){
                menu.close();
                apply(choices[choice].prompt);
            }else if(admin){
                editPreset(edit===undefined?null:choices[edit],current,render);
            }
        };
        try{
            const data=await presetRequest();
            if(menu.open) render(data);
        }catch{
            if(menu.open) render({},t('presetError'));
        }
    }
    function editPreset(item,current,refresh){
        const title=t(item?'presetEditTitle':'presetNew');
        const editor=dialog('preset-editor',`<form>
            <strong>${title}</strong>
            <label>${t('presetName')}<input name="presetName" required maxlength="80" autofocus></label>
            <label>${t('presetDescription')}<input name="description" maxlength="240"></label>
            <label>${t('prompt')}<textarea name="prompt" required minlength="2" maxlength="16000" rows="7"></textarea></label>
            <label>${t('presetScope')}<select name="scope">
                <option value="all">${t('presetAll')}</option><option value="tiles">${t('tiles')}</option><option value="local">${t('local')}</option>
            </select></label>
            <small role="status">${t('presetShared')}</small>
            <footer>${item?`<button type="button" data-remove>${t('presetDelete')}</button>`:''}
            <button type="button" data-close>${t('presetCancel')}</button><button type="submit">${t('presetSave')}</button></footer>
        </form>`);
        editor.setAttribute('aria-label',title);
        const form=editor.querySelector('form'),f=form.elements,status=form.querySelector('small');
        f.presetName.value=item?.name || '';
        f.description.value=item?.description || '';
        f.prompt.value=item?.prompt ?? current;
        f.scope.value=item?.scope || 'all';
        form.querySelector('[data-close]').onclick=()=>editor.close();
        async function save(method,data){
            if(form.inert) return;
            form.inert=true;
            status.textContent=t('wait');
            try{
                const result=await presetRequest(method,item,data);
                editor.close();
                refresh(result);
            }catch(error){
                form.inert=false;
                status.textContent=error.name==='Error'?error.message:t('presetError');
            }
        }
        form.onsubmit=e=>{
            e.preventDefault();
            const data={name:f.presetName.value.trim(),description:f.description.value.trim(),prompt:f.prompt.value.trim(),scope:f.scope.value};
            if(!data.name || data.prompt.length<2){status.textContent=t('presetInvalid');return;}
            save(item?'PUT':'POST',data);
        };
        if(item) form.querySelector('[data-remove]').onclick=()=>{
            if(window.confirm(t('presetConfirm')+' '+item.name)) save('DELETE');
        };
    }
    function repairPrice(dialog,button){
        let key, timer, seq=0;
        dialog.addEventListener('close',()=>{clearTimeout(timer);seq++;});
        return (provider,id,res,count,prompt)=>{
            const spec={id,res,promptChars:Array.from(prompt.trim()).length};
            const next=JSON.stringify([provider,spec,count]);
            if(key===next) return;
            key=next;
            const request=++seq;
            clearTimeout(timer);
            const render=quote=>{
                button.textContent=t('start')+' · '+(quote?.label || t('noPrice'));
                button.title=quote?.title || '';
            };
            render(null);
            if(provider!=='runninghub' || !id || !count) return;
            timer=setTimeout(async()=>{
                try{
                    const quote=await window.RHPriceBadge.imageBatch(spec,count);
                    if(request===seq) render(quote);
                }catch{ /* Keep the no-estimate label. */ }
            },180);
        };
    }
    function localEditor({node,item}){
        const models=availableLocalModels();
        if(!models.length){toast(t('localNone'));return;}
        const localKey=()=>memoryKey()?memoryKey()+'.local':'';
        const key=localKey(), saved=previous(key) || {};
        const slider=(name,value,min,max,unit)=>`<label class="local-slider">${t(name)}
            <input type="range" name="${name}" value="${value}" min="${min}" max="${max}"><output data-unit="${unit}"></output></label>`;
        const d=dialog('tile-panel local-panel',`<form>
            <header><strong>${t('local')}</strong><button type="button" data-close aria-label="${t('close')}">×</button></header>
            <div class="tile-columns">
                <section class="tile-left">
                    <div class="tile-stage"><div><img alt=""><canvas class="local-band"></canvas><canvas class="local-ink"></canvas><div class="local-box" hidden></div><i hidden></i></div></div>
                    <div class="local-view" title="${t('navigate')}"><button type="button" data-fit>${t('fit')}</button><output data-zoom>100%</output></div>
                    <div class="local-legend"><span>${t('ink')}</span><span>${t('band')}</span><span>${t('frame')}</span></div>
                    <div class="local-metrics"></div>
                </section>
                <section class="tile-settings">
                    <h3 class="tile-step"><b>1</b>${t('area')}</h3>
                    <div class="local-tools">${['pen','eraser','clear'].map(k=>`<button type="button" data-tool="${k}">${t(k)}</button>`).join('')}</div>
                    <label class="local-fill"><input type="checkbox" name="fill" checked> ${t('fill')}</label>
                    ${slider('brushSize',48,1,512,'px')}
                    ${slider('context',50,0,200,'%')}
                    ${slider('feather',16,0,128,'px')}
                    <small>${t('localHint')}</small>
                    <h3 class="tile-step"><b>2</b>${t('localParams')}</h3>
                    <div class="tile-line"><span>${t('model')}</span><strong>${t('nanoEdit')}</strong></div>
                    <div class="tile-generation local-versions" role="radiogroup" aria-label="${t('model')}">${versionButtons(models,saved)}</div>
                    <div class="tile-generation local-generation"></div>
                    <div class="tile-tolerance"><label><input type="checkbox" name="tolerance" checked> ${t('tolerance')}</label><small>${t('toleranceHint')}</small></div>
                    <h3 class="tile-step"><b>3</b><label for="local-prompt">${t('prompt')}</label>${promptActions()}</h3>
                    <textarea id="local-prompt" name="prompt" required minlength="2" maxlength="16000" rows="5"></textarea>
                </section>
            </div>
            <footer><strong role="status"></strong><button class="tile-primary" disabled>${t('start')}</button></footer>
        </form>`);
        const q=s=>d.querySelector(s), form=q('form'), f=form.elements;
        const img=q('img'), stage=q('.tile-stage'), frame=q('.local-box'), cursor=q('.tile-stage i');
        const ink=q('.local-ink'), ctx=ink.getContext('2d',{willReadFrequently:true}), band=q('.local-band');
        const start=q('.tile-primary'), status=q('[role=status]'), metrics=q('.local-metrics');
        let plan,body,bounds,seq=0,timer,loaded=false,busy=false,tool='pen',stroke,target;
        q('[data-close]').onclick=()=>d.close();
        d.setAttribute('aria-label',t('local'));
        for(const k of ['context','feather','brushSize']) if(saved[k]!=null) f[k].value=saved[k];
        bindPrompts(form,'local');
        f.prompt.value=saved.prompt || t('localPrompt');
        f.tolerance.checked=saved.tolerance!==false;
        q('.local-generation').innerHTML=localControls(saved);
        const price=repairPrice(d,start);
        f.fill.checked=saved.fill!==false;
        const raw=document.createElement('canvas');raw.width=0;
        let pan=null, space=false, zoom=1, dx=0, dy=0, fixedScale=0;
        function sliders(){
            for(const output of d.querySelectorAll('[data-unit]')) output.value=output.previousElementSibling.value+output.dataset.unit;
        }
        sliders();
        function ready(){
            price('runninghub',f.versionModel.value,f.resolution.value,1,f.prompt.value);
            start.disabled=busy || !plan || f.prompt.value.trim().length<2 || !!stroke;
        }
        function draw(){
            if(!loaded) return;
            const [w,h]=plan?.padded || [ink.width,ink.height], [ox,oy]=plan?.offset || [0,0];
            const fit=Math.min(stage.clientWidth/w,stage.clientHeight/h);
            const scale=fixedScale || fit;
            if(!scale) return;
            zoom=scale/fit;
            q('[data-zoom]').value=Math.round(100*zoom)+'%';
            const left=(stage.clientWidth-ink.width*scale)/2+dx-ox*scale;
            const top=(stage.clientHeight-ink.height*scale)/2+dy-oy*scale;
            img.parentElement.style.cssText=`width:${w*scale}px;height:${h*scale}px;left:${fixedScale?left:(stage.clientWidth-w*scale)/2}px;top:${fixedScale?top:(stage.clientHeight-h*scale)/2}px`;
            for(const el of [img,ink,band]) el.style.cssText=`position:absolute;left:${100*ox/w}%;top:${100*oy/h}%;width:${100*ink.width/w}%;height:${100*ink.height/h}%`;
            frame.hidden=!plan;
            if(!plan) return;
            const [x,y,cw,ch]=plan.boxes[0];
            frame.style.cssText=`left:${100*(x+ox)/w}%;top:${100*(y+oy)/h}%;width:${100*cw/w}%;height:${100*ch/h}%`;
        }
        function moveView(x,y,factor){
            const r=ink.getBoundingClientRect(), s=stage.getBoundingClientRect();
            if(!r.width) return;
            fixedScale=r.width/ink.width*factor;
            dx=zoomOffset(x,r.left+r.width/2,s.left+s.width/2,factor);
            dy=zoomOffset(y,r.top+r.height/2,s.top+s.height/2,factor);
            cursor.hidden=true;
            draw();
        }
        stage.oncontextmenu=e=>e.preventDefault();
        stage.onwheel=e=>{
            e.preventDefault();
            if(!loaded || busy || stroke || pan) return;
            if(e.ctrlKey || e.metaKey){
                const size=+f.brushSize.value;
                f.brushSize.value=size-Math.sign(e.deltaY)*Math.max(1,Math.round(size*.12));
                sliders();
                if(e.target===ink) paint(e);
                return;
            }
            const next=Math.min(64,Math.max(.25,zoom*Math.exp(-e.deltaY*(e.deltaMode ? .05 : .0015))));
            moveView(e.clientX,e.clientY,next/zoom);
        };
        q('[data-fit]').onclick=()=>{fixedScale=dx=dy=0;cursor.hidden=true;draw();};
        d.addEventListener('keydown',e=>{
            if(e.code!=='Space' || e.target.closest('textarea,[contenteditable=true]')) return;
            if(e.target.closest('button,input,select') && !stage.matches(':hover')) return;
            e.preventDefault();space=true;stage.classList.add('grab');
        });
        function endSpace(){space=false;stage.classList.remove('grab');}
        d.addEventListener('keyup',e=>{if(e.code==='Space') endSpace();});
        window.addEventListener('blur',endSpace);
        d.addEventListener('close',()=>window.removeEventListener('blur',endSpace));
        stage.addEventListener('pointerdown',e=>{
            if(!loaded || busy || stroke || pan || !(e.button===1 || (space && e.button===0))) return;
            e.preventDefault();e.stopPropagation();stage.setPointerCapture(e.pointerId);
            moveView(0,0,1);
            pan={id:e.pointerId,x:e.clientX-dx,y:e.clientY-dy};
        },true);
        stage.onpointermove=e=>{
            if(pan?.id!==e.pointerId) return;
            dx=e.clientX-pan.x;dy=e.clientY-pan.y;draw();
        };
        stage.onlostpointercapture=e=>{if(pan?.id===e.pointerId) pan=null;};
        const observer=new ResizeObserver(draw);
        observer.observe(stage);
        d.addEventListener('close',()=>{seq++;clearTimeout(timer);observer.disconnect();});
        function preview(){
            clearTimeout(timer);
            const id=++seq;
            plan=null; frame.hidden=true; metrics.textContent=''; ready();
            if(!loaded || !bounds){status.textContent=t(loaded?'paintFirst':'wait');draw();return;}
            status.textContent=t('wait');
            body={canvas_id:canvasId,source_id:node.id,url:item.url,provider_id:'runninghub',model:f.versionModel.value,thinking_level:f.thinking_level.value,
                region:bounds,context:+f.context.value,feather:+f.feather.value,aspect_ratio:f.ratio.value,resolution:f.resolution.value};
            timer=setTimeout(async()=>{
                try{
                    const p=await api('/preview',body);
                    if(id!==seq) return;
                    plan=p; draw();
                    const dims=p.explicit?p.request_size.join(' × '):p.resolution.toUpperCase();
                    metrics.textContent=`${t('orig')} ${p.original.join(' × ')} · ${t('frame')} ${p.tile.join(' × ')} · ${p.ratio} → ${dims}`;
                    status.textContent=p.padded.some((n,i)=>n>p.original[i])?t('localPad'):t('localReady');
                    ready();
                }catch(err){if(id===seq) status.textContent=err.message;}
            },150);
        }
        function showBand(){
            // Visualize only. The uploaded mask is built from the ink layer alone.
            const scale=Math.min(1,1200/Math.max(ink.width,ink.height));
            const w=band.width=Math.ceil(ink.width*scale),h=band.height=Math.ceil(ink.height*scale);
            const radius=+f.feather.value*scale;
            if(!radius || !bounds) return;
            const c=band.getContext('2d');
            c.drawImage(ink,0,0,w,h);
            const pixels=c.getImageData(0,0,w,h), data=pixels.data;
            const dist=new Float32Array(w*h);
            for(let i=0;i<dist.length;i++) dist[i]=data[4*i+3]?0:Infinity;
            for(const dir of [1,-1]){
                for(let i=dir===1?0:dist.length-1;i>=0 && i<dist.length;i+=dir){
                    const row=i-w*dir, x=i%w;
                    if(dist[i]===0) continue;
                    let best=dist[i];
                    if(x-dir>=0 && x-dir<w) best=Math.min(best,1+dist[i-dir]);
                    if(row>=0 && row<dist.length){
                        best=Math.min(best,1+dist[row]);
                        if(x) best=Math.min(best,Math.SQRT2+dist[row-1]);
                        if(x<w-1) best=Math.min(best,Math.SQRT2+dist[row+1]);
                    }
                    dist[i]=best;
                }
            }
            for(let i=0;i<dist.length;i++){
                data[4*i]=255;data[4*i+1]=190;data[4*i+2]=36;
                data[4*i+3]=dist[i]>0 && dist[i]<radius?170-90*dist[i]/radius:0;
            }
            c.putImageData(pixels,0,0);
        }
        // Keep original strokes only inside their bounds. The fill canvas can be
        // much smaller than the full-resolution photo.
        let rawX=0,rawY=0;
        function restoreInk(){
            if(!raw.width) return;
            ctx.clearRect(rawX,rawY,raw.width,raw.height);
            ctx.globalCompositeOperation='source-over';
            ctx.drawImage(raw,rawX,rawY);
            raw.width=0;
        }
        function changed(){
            raw.width=0;
            bounds=maskBounds(ctx.getImageData(0,0,ink.width,ink.height).data,ink.width,ink.height);
            if(bounds && f.fill.checked){
                const [x,y,r,b]=bounds;
                rawX=Math.max(0,x-1);rawY=Math.max(0,y-1);
                raw.width=Math.min(ink.width,r+1)-rawX;
                raw.height=Math.min(ink.height,b+1)-rawY;
                raw.getContext('2d').drawImage(ink,-rawX,-rawY);
                const filled=window.MaskEditor.fillHolesInLayer(raw,[255,57,78]);
                if(filled){
                    ctx.globalCompositeOperation='source-over';
                    ctx.drawImage(filled,rawX,rawY);
                    bounds=maskBounds(ctx.getImageData(rawX,rawY,raw.width,raw.height).data,raw.width,raw.height)
                        .map((v,i)=>v+(i%2?rawY:rawX));
                }
            }
            showBand();preview();
        }
        function showTool(){
            const active=stroke?.tool || tool;
            cursor.classList.toggle('is-erase',active==='eraser');
            for(const btn of d.querySelectorAll('[data-tool]')) if(btn.dataset.tool!=='clear') btn.setAttribute('aria-pressed',btn.dataset.tool===active);
        }
        showTool();
        q('.local-tools').onclick=e=>{
            const mode=e.target.dataset.tool;
            if(!mode || !loaded || busy || stroke) return;
            if(mode==='clear'){ctx.clearRect(0,0,ink.width,ink.height);changed();}
            else {tool=mode;showTool();}
        };
        function paint(e){
            if(!loaded || busy) return;
            const r=ink.getBoundingClientRect(), size=+f.brushSize.value;
            const x=(e.clientX-r.left)*ink.width/r.width,y=(e.clientY-r.top)*ink.height/r.height;
            const parent=ink.parentElement.getBoundingClientRect(),diameter=Math.max(3,size*r.width/ink.width);
            cursor.hidden=false;
            cursor.style.cssText=`left:${e.clientX-parent.left}px;top:${e.clientY-parent.top}px;width:${diameter}px;height:${diameter}px`;
            if(!stroke || stroke.id!==e.pointerId) return;
            ctx.globalCompositeOperation=stroke.tool==='pen'?'source-over':'destination-out';
            ctx.strokeStyle='#ff394e';ctx.lineCap='round';ctx.lineWidth=size;
            ctx.beginPath();ctx.moveTo(stroke.x??x,stroke.y??y);ctx.lineTo(x,y);ctx.stroke();
            stroke.x=x;stroke.y=y;
        }
        ink.onpointerdown=e=>{
            if(!loaded || busy || pan || stroke || (e.button!==0 && e.button!==2)) return;
            e.preventDefault();
            restoreInk();
            ink.setPointerCapture(e.pointerId);
            stroke={id:e.pointerId,tool:e.button===2?'eraser':tool};
            showTool();
            seq++;clearTimeout(timer);frame.hidden=true;band.width=1;ready();paint(e);
        };
        ink.onpointermove=paint;
        ink.onpointerleave=()=>cursor.hidden=true;
        ink.onpointerup=ink.onpointercancel=ink.onlostpointercapture=e=>{
            if(stroke?.id===e.pointerId){stroke=null;showTool();cursor.hidden=true;changed();}
        };
        form.oninput=e=>{
            sliders();
            if(e.target===f.fill){if(loaded){restoreInk();changed();}return;}
            if(['prompt','tolerance','brushSize'].includes(e.target.name)){ready();return;}
            if(e.target===f.feather && loaded) showBand();
            preview();
        };
        status.textContent=t('wait');
        img.onerror=()=>status.textContent=t('localInvalid');
        img.onload=async()=>{
            try{
                if(img.naturalWidth*img.naturalHeight>48000000 || Math.max(img.naturalWidth,img.naturalHeight)>32768){
                    status.textContent=t('localInvalid');return;
                }
                ink.width=img.naturalWidth;ink.height=img.naturalHeight;
                if(item.mask?.url){
                    const old=new Image();old.src=displayMediaUrl(item.mask);
                    await old.decode();
                    ctx.drawImage(old,0,0,ink.width,ink.height);
                    const pixels=ctx.getImageData(0,0,ink.width,ink.height), a=pixels.data;
                    for(let i=0;i<a.length;i+=4){
                        a[i+3]=a[i]>127 && a[i+3]>127?255:0;
                        a[i]=255;a[i+1]=57;a[i+2]=78;
                    }
                    ctx.putImageData(pixels,0,0);
                }
                loaded=true;draw();changed();
            }catch(err){
                // Reset the bitmap if an old cross-origin mask tainted the canvas.
                ink.width=img.naturalWidth;loaded=true;draw();status.textContent=t('maskRead');
            }
        };
        img.src=item.url;
        function encodeMask(){
            const out=document.createElement('canvas');
            out.width=ink.width;out.height=ink.height;
            const c=out.getContext('2d');
            c.drawImage(ink,0,0);
            c.globalCompositeOperation='source-in';c.fillStyle='white';c.fillRect(0,0,out.width,out.height);
            c.globalCompositeOperation='destination-over';c.fillStyle='black';c.fillRect(0,0,out.width,out.height);
            return out.toDataURL('image/png').split(',')[1];
        }
        form.onsubmit=async e=>{
            e.preventDefault();
            if(start.disabled || !selectionScaleRoleAllowed()) return;
            if(key!==localKey()){status.textContent=t('changed');return;}
            busy=true;ready();status.textContent=t('wait');
            const payload={...body,version:plan.version,tolerance:f.tolerance.checked,prompt:f.prompt.value.trim()};
            const snapshot={};
            for(const k of ['model','context','feather','aspect_ratio','resolution','thinking_level','tolerance','prompt']) snapshot[k]=payload[k];
            snapshot.standardDefault=true;
            snapshot.fill=f.fill.checked;
            snapshot.brushSize=f.brushSize.value;
            q('.tile-settings').inert=true;
            try{
                payload.mask_png=encodeMask();
                if(!payload.mask_png) throw Error(t('maskRead'));
                if(!target){
                    pushUndo();
                    const r=nodeRect(node);
                    target=createImageGenerationNode({x:r.x+r.width+180,y:r.y+100},
                        {skipUndo:true,select:true,deferRender:true,deferSave:true,settingsMemory:false});
                    target.repairMode='local';target.title=t('local');addConnection(node.id,target.id,'input');
                    render();updateComposer();scheduleSave();
                }
                if(!await saveCanvas() || !nodes.some(n=>n.id===target.id) || !d.open) throw Error(t('changed'));
                const job=await api('',{...payload,node_id:target.id});
                remember(key,snapshot);d.close();watch(target.id,job);
            }catch(err){
                busy=false;q('.tile-settings').inert=false;ready();status.textContent=err.message;restore();
            }
        };
    }

    function editor({node,item}){
        const heading=(n,key)=>`<h3 class="tile-step"><b>${n}</b>${t(key)}</h3>`;
        const stepper=name=>`<div class="tile-axis"><label for="tile-${name}">${t(name)}</label>
            <div><button type="button" data-axis="${name}" data-step="-1" aria-label="${t('decrease')} ${t(name)}">−</button>
            <input type="number" id="tile-${name}" name="${name}" min="1" max="64" required inputmode="numeric">
            <button type="button" data-axis="${name}" data-step="1" aria-label="${t('increase')} ${t(name)}">+</button></div></div>`;
        const check = key=>`<label><input type="checkbox" name="${key}" checked> ${t(key)}</label>`;
        const d = dialog('tile-panel', `<form>
            <header>
                <strong id="tile-repair-title">${t('tiles')}</strong>
                <div class="tile-modes" role="tablist" aria-label="${t('mode')}">
                    <button type="button" role="tab" id="tile-grid-tab" aria-selected="true" aria-controls="tile-grid-panel">
                        <svg viewBox="0 0 20 20" aria-hidden="true"><rect x="2" y="2" width="16" height="16" rx="3"/><path d="M2 10h16M10 2v16"/></svg>
                        ${t('gridMode')}
                    </button>
                    <button type="button" role="tab" aria-selected="false" disabled>
                        <svg viewBox="0 0 20 20" aria-hidden="true"><rect x="2" y="2" width="16" height="16" rx="3"/><path d="M2 13l9-5 7 4M11 8l2-6M7 10.2 9 18"/></svg>
                        ${t('freeMode')}<small>${t('comingSoon')}</small>
                    </button>
                </div>
                <button type="button" data-tile-close aria-label="${t('close')}">×</button>
            </header>
            <div class="tile-columns" id="tile-grid-panel" role="tabpanel" aria-labelledby="tile-grid-tab">
                <section class="tile-left">
                    <div class="tile-stage"><div><img alt=""><div></div></div></div>
                    <div class="tile-line">${check('grid')}${check('shade')}</div>
                    <div class="tile-summary" data-summary></div>
                </section>
                <section class="tile-settings">
                    <div class="tile-line">${heading(1,'setup')}<output class="tile-total"></output></div>
                    <div class="tile-axes">${stepper('columns')}
                        <button type="button" class="tile-swap" title="${t('swap')}" aria-label="${t('swap')}">⇄</button>
                        ${stepper('rows')}</div>
                    <div class="tile-overlap"><label>${t('percent')}<input type="number" name="percent" min="0" max="50" value="20" required></label>
                    <input name="slider" aria-label="${t('percent')}" type="range" min="0" max="50" value="20"></div>
                    ${heading(2,'perTile')}
                    <div><span id="tile-model-label">${t('model')}</span>
                    <button type="button" class="tile-model" aria-haspopup="dialog" aria-labelledby="tile-model-label tile-model-value"><span id="tile-model-value"></span>⌄</button></div>
                    <div class="tile-generation"></div>
                    <div class="tile-tolerance">${check('tolerance')}<small>${t('toleranceHint')}</small></div>
                    <div><div class="tile-line"><label for="tile-prompt">${t('prompt')}</label>${promptActions()}</div>
                    <textarea id="tile-prompt" name="prompt" required rows="4">${t('default')}</textarea></div>
                </section>
            </div>
            <footer><div><strong role="status"></strong><small>${t('mergeHint')}</small></div><button class="tile-primary" disabled>${t('start')}</button></footer>
        </form>`);
        const form = d.querySelector('form'), f = form.elements;
        const status = d.querySelector('[role=status]'), start = d.querySelector('.tile-primary');
        const img = d.querySelector('img'), stage = img.parentElement.parentElement;
        img.src = item.url;
        d.setAttribute('aria-labelledby','tile-repair-title');
        d.querySelector('[data-tile-close]').onclick = ()=>d.close();
        const source = {canvas_id:canvasId,source_id:node.id,url:item.url};
        const key=memoryKey(), saved=previous(key);
        const groups=modelGroups();
        const models=groups.flatMap(g=>g.entries.flatMap(family=>family.items));
        models.forEach((m,i)=>{m.index=i;});
        let selected=initialModel(models,saved);
        const trigger=d.querySelector('.tile-model');
        const values=['percent','prompt'];
        const flags=['grid','shade','tolerance'];
        let controls, loading=0;
        if(saved){
            for(const name of values) if(typeof saved[name]==='string') f[name].value=saved[name];
            for(const name of flags) if(typeof saved[name]==='boolean') f[name].checked=saved[name];
        }
        bindPrompts(form,'tiles');
        const initial=savedGrid(saved);
        let legacyAuto=initial.columns===0;
        const total=d.querySelector('.tile-total'), metrics=d.querySelector('[data-summary]');
        const axes=d.querySelector('.tile-axes');
        function setGrid(columns,rows){
            f.columns.value=columns || '';
            f.rows.value=rows || '';
        }
        setGrid(initial.columns,initial.rows);
        axes.onclick=e=>{
            const button=e.target.closest('button');
            if(!button) return;
            legacyAuto=false;
            if(button.classList.contains('tile-swap')) setGrid(f.rows.value,f.columns.value);
            else {
                const field=f[button.dataset.axis];
                field.value=Math.max(1,Math.min(64,+field.value + Number(button.dataset.step)));
            }
            preview();
        };
        f.slider.value=f.percent.value;
        function showModel(){
            trigger.disabled=!models.length;
            trigger.querySelector('span').textContent=selected ? selected.label : t(models.length?'missing':'none');
            trigger.title=selected ? selected.platform+' · '+selected.model : '';
        }
        showModel();
        trigger.onclick=()=>openPicker(trigger,groups,selected,index=>{
            selected=models[index]; showModel(); loadControls();
        });
        const price=repairPrice(d,start);
        let plan, body, seq=0, timer, busy=false, target;
        img.nextElementSibling.onclick=e=>{
            if(plan && e.target.hasAttribute('data-block')) showCrop(img,plan,+e.target.dataset.block);
        };
        img.nextElementSibling.onkeydown=e=>{
            if(['Enter',' '].includes(e.key)){e.preventDefault();e.target.click();}
        };
        function draw(){
            if(!plan) return;
            const [w,h] = plan.padded;
            const [x,y] = plan.offset;
            img.style.cssText=`position:absolute;left:${100*x/w}%;top:${100*y/h}%;width:${100*plan.original[0]/w}%;height:${100*plan.original[1]/h}%`;
            const scale = Math.min(stage.clientWidth/w,stage.clientHeight/h);
            img.parentElement.style.cssText = `width:${w*scale}px;height:${h*scale}px`;
            img.nextElementSibling.innerHTML = rectangles(plan,f.grid.checked,f.shade.checked);
        }
        const observer = new ResizeObserver(draw);
        observer.observe(stage);
        d.addEventListener('close',()=>{observer.disconnect(); clearTimeout(timer); seq++;});
        function ready(){
            price(selected?.provider_id,selected?.model,f.resolution?.value || controls?.default,plan?.count,f.prompt.value);
            start.disabled = busy || !plan || !selected || !f.prompt.value.trim();
            if(plan) status.textContent = plan.count+' '+t('blocks')+' · '+t('expected')+' '+plan.count+' '+t('callUnit');
        }
        async function loadControls(){
            const token=++loading;
            const group=d.querySelector('.tile-generation');
            group.innerHTML='';
            controls=null;
            preview();
            if(!selected) return;
            const {provider_id,model}=selected;
            try{
                const data=await api('/options?'+new URLSearchParams({provider_id,model}));
                if(token!==loading || !d.open) return;
                const last=saved?.provider_id===provider_id && saved.model===model ? saved : null;
                const ratio=data.ratios.includes(last?.aspect_ratio)?last.aspect_ratio:'auto';
                const tier=data.resolutions.includes(last?.resolution)?last.resolution:data.default;
                controls=data;
                group.innerHTML=generationButtons('ratio',data.ratios.length?['auto',...data.ratios]:[],ratio)
                    +generationButtons('resolution',data.resolutions,tier);
                preview();
            }catch(e){if(token===loading) status.textContent=e.message;}
        }
        function preview(){
            const id = ++seq;
            clearTimeout(timer);
            plan = null;
            img.removeAttribute('style');
            img.parentElement.removeAttribute('style');
            img.nextElementSibling.innerHTML = '';
            metrics.replaceChildren();
            const grid=legacyAuto?initial:gridValues(+f.columns.value,+f.rows.value);
            total.textContent=grid?grid.count+' '+t('blocks'):'—';
            for(const btn of axes.querySelectorAll('[data-axis]')){
                const value=+f[btn.dataset.axis].value;
                btn.disabled=btn.dataset.step==='-1'?value<=1:value>=64;
            }
            ready();
            if(!grid){status.textContent=t('gridLimit');return;}
            status.textContent = selected ? t('wait') : t(models.length?'missing':'none');
            if(!controls || !selected) return;
            if(!f.percent.validity.valid){status.textContent=t('invalid');return;}
            timer = setTimeout(async ()=>{
                body = {...source,count:grid.count,columns:grid.columns,
                    provider_id:selected.provider_id,model:selected.model,
                    aspect_ratio:f.ratio?.value || 'auto',resolution:f.resolution?.value || controls.default,
                    overlap_percent:+f.percent.value};
                try{
                    const p = await api('/preview',body);
                    if(id !== seq) return;
                    if(legacyAuto){
                        legacyAuto=false;
                        setGrid(p.xs.length,p.ys.length);
                        preview();
                        return;
                    }
                    metrics.innerHTML=summary(p,body.resolution);
                    plan=p;
                    draw(); ready();
                }catch(e){if(id===seq) status.textContent=e.message;}
            },240);
        }
        form.oninput = e=>{
            if(e.target===f.columns || e.target===f.rows) legacyAuto=false;
            if(e.target===f.slider) f.percent.value=f.slider.value;
            if(e.target===f.percent) f.slider.value=f.percent.value;
            if(e.target.name==='tolerance') return;
            if(['grid','shade'].includes(e.target.name)) draw();
            else if(['model','prompt','restore'].includes(e.target.name)) ready();
            else preview();
        };
        loadControls();
        form.onsubmit = async e=>{
            e.preventDefault();
            if(start.disabled || !selectionScaleRoleAllowed()) return;
            if(key!==memoryKey()){status.textContent=t('changed');return;}
            const {provider_id,model}=selected;
            const snapshot={provider_id,model,columns:f.columns.value,rows:f.rows.value,aspect_ratio:body.aspect_ratio,resolution:body.resolution};
            for(const name of values) snapshot[name]=f[name].value;
            for(const name of flags) snapshot[name]=f[name].checked;
            const payload = {...body,provider_id,model,version:plan.version,
                tolerance:f.tolerance.checked,prompt:f.prompt.value.trim()};
            busy=true; ready(); status.textContent=t('wait');
            try{
                if(!target){
                    pushUndo();
                    const r = nodeRect(node);
                    target = createImageGenerationNode({x:r.x+r.width+180,y:r.y+100},
                        {skipUndo:true,select:true,deferRender:true,deferSave:true,settingsMemory:false});
                    target.repairMode='tiles';target.title=t('tiles');
                    addConnection(node.id,target.id,'input');
                    render(); updateComposer(); scheduleSave();
                }
                if(!await saveCanvas() || !nodes.some(n=>n.id===target.id) || !d.open) throw Error(t('changed'));
                const job = await api('',{...payload,node_id:target.id});
                remember(key,snapshot);
                d.close(); watch(target.id,job);
            }catch(err){
                busy=false; ready(); status.textContent=err.message;
                restore();
            }
        };
    }

    function progress(node){
        const job = jobs.get(node.id);
        if(!job || node.images?.length) return '';
        const done = job.blocks.filter(b=>b.state==='done').length;
        const unknown = job.blocks.some(b=>b.state==='unknown');
        const failed = job.status==='failed';
        if(job.plan.local && job.error==='Local crop exceeds 15 MB'){
            return `<div class="tile-progress"><strong>${t('cropTooLarge')}</strong>
                <section><button data-tile="dismiss">${t('dismiss')}</button></section></div>`;
        }
        const blocked=failed && unknown && job.can_check===false && !job.offline;
        const diag=job.diagnostic;
        const details=diag?[t(diag.issue),diag.detail,diag.http>=400 && 'HTTP '+diag.http,diag.code && 'RunningHub '+diag.code].filter(Boolean).join(' · '):'';
        const action = job.offline ? 'refresh' : failed ? (unknown ? 'check' : done===job.blocks.length ? 'combine' : 'again') : 'cancel';
        const deviations = job.blocks.map((b,i)=>b.state==='mismatch' && b.actual
            ? `#${i+1} · ${b.actual.join('×')} · ${(100*b.deviation).toFixed(2)}%` : '').filter(Boolean);
        const accept = action==='again' && job.tolerance && !job.cancelled && deviations.length+done===job.blocks.length;
        const actionLabel=job.plan.local && action==='again'?'localRetry':accept?'regenerate':action;
        const blocks = job.blocks.map((b,i)=>`<div class="tile-${b.state}">${b.url ? '<img src="'+escapeAttr(b.url)+'" alt="">' : i+1}</div>`).join('');
        return `<div class="tile-progress">
            <strong>${job.cancelled ? t('cancelled') : unknown ? t('unknown') : job.blocks.some(b=>b.state==='mismatch') ? t('mismatch') : failed ? t('fail') : t(job.plan.local?'local':'tiles')} · ${done}/${job.blocks.length}</strong>
            <div style="grid-template-columns:repeat(${job.plan.xs.length},1fr)">${blocks}</div>
            ${details?`<small>${escapeHtml(details)}</small>`:''}
            ${blocked?`<small>${t('noTaskId')}</small>`:''}
            ${deviations.length ? `<small>${escapeHtml(job.plan.tile.join('×')+' → '+deviations.join(' / '))}</small>` : ''}
            <section>${accept ? `<button data-tile="accept">${t('accept')}</button>` : ''}${blocked?'':`<button data-tile="${action}" ${job.cancelled ? 'disabled':''}>${t(actionLabel)}</button>`}
            ${failed ? '<button data-tile="dismiss">'+t('dismiss')+'</button>':''}</section>
        </div>`;
    }

    function update(id,job){
        if(job) jobs.set(id,job); else jobs.delete(id);
        const node=nodes.find(n=>n.id===id);
        const el=document.querySelector('.image-node[data-id="'+CSS.escape(id)+'"]');
        if(!el || !node) return;
        el.querySelector('.tile-progress')?.remove();
        el.insertAdjacentHTML('beforeend',progress(node));
    }

    async function watch(id,job){
        update(id,job);
        let failures=0;
        while(jobs.get(id)===job && ['queued','running'].includes(job.status)){
            await new Promise(resolve=>setTimeout(resolve,1800));
            if(jobs.get(id)!==job || !nodes.some(n=>n.id===id)) return;
            try{
                const next=await api('/'+job.id);
                if(jobs.get(id)!==job) return;
                failures=0;
                job=next;
                update(id,job.status==='succeeded'||(job.cancelled && job.status==='failed') ? null : job);
            }catch(e){
                if(++failures>=3){update(id,{...job,offline:true});return;}
            }
        }
    }
    async function restore(){
        if(!canvasId || !selectionScaleRoleAllowed()) return;
        try{
            const list = await api('?canvas_id='+encodeURIComponent(canvasId));
            for(const [id,job] of Object.entries(list)) if(!jobs.has(id)) watch(id,job);
        }catch(e){console.warn('Tile repair',e.message);}
    }
    for(const name of ['pointerdown','mousedown','click']){
        document.addEventListener(name,async e=>{
            if(!e.target.closest?.('.tile-progress')) return;
            e.stopPropagation();
            const btn=e.target.closest('[data-tile]');
            if(name!=='click'||!btn||btn.disabled) return;
            const id=btn.closest('.image-node').dataset.id, job=jobs.get(id);
            const action=btn.dataset.tile;
            if(!job) return;
            if(action==='dismiss') return update(id,null);
            if(action==='again' && !confirm(t(job.plan.local?'localConfirm':'confirm'))) return;
            if(action==='accept' && !confirm(t(job.blocks.some(b=>b.state==='mismatch' && b.deviation>.03)?'largeCrop':'crop'))) return;
            btn.disabled=true;
            try{
                if(action==='cancel'){
                    await api('/'+job.id+'/cancel',{});
                }else{
                    const next = action==='refresh' ? await api('/'+job.id) : await api('/'+job.id+(action==='accept'?'/accept':'/retry'),{});
                    if(next.status==='succeeded') update(id,null); else watch(id,next);
                }
            }catch(err){btn.disabled=false;toast(err.message);}
        },true);
    }
    return {menu,progress,restore};
})();
