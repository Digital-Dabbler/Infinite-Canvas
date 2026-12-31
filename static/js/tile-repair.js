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
            throw Error(response.status === 409 ? t('changed') : response.status === 422 ? t('invalid')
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
        const d = dialog('tile-menu', `<section><button>${t('tiles')}</button><button disabled>${t('local')}</button></section>`);
        const r = button.getBoundingClientRect();
        d.style.left = Math.max(4, Math.min(innerWidth-d.offsetWidth-6, r.left)) + 'px';
        d.style.top = (innerHeight-r.bottom > d.offsetHeight+8 ? r.bottom+6 : Math.max(4,r.top-d.offsetHeight-6))+'px';
        d.querySelector('button').onclick = ()=>{ d.close(); editor(source); };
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
                <span>${shape}${v==='auto'?t('auto'):escapeHtml(v)}</span></label>`;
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
                    <label>${t('prompt')}<textarea name="prompt" required rows="4">${t('default')}</textarea></label>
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
                    target.title=t('tiles');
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
        const action = job.offline ? 'refresh' : failed ? (unknown ? 'check' : done===job.blocks.length ? 'combine' : 'again') : 'cancel';
        const deviations = job.blocks.map((b,i)=>b.state==='mismatch' && b.actual
            ? `#${i+1} · ${b.actual.join('×')} · ${(100*b.deviation).toFixed(2)}%` : '').filter(Boolean);
        const accept = action==='again' && job.tolerance && !job.cancelled && deviations.length+done===job.blocks.length;
        const blocks = job.blocks.map((b,i)=>`<div class="tile-${b.state}">${b.url ? '<img src="'+escapeAttr(b.url)+'" alt="">' : i+1}</div>`).join('');
        return `<div class="tile-progress">
            <strong>${job.cancelled ? t('cancelled') : unknown ? t('unknown') : job.blocks.some(b=>b.state==='mismatch') ? t('mismatch') : failed ? t('fail') : t('tiles')} · ${done}/${job.blocks.length}</strong>
            <div style="grid-template-columns:repeat(${job.plan.xs.length},1fr)">${blocks}</div>
            ${deviations.length ? `<small>${escapeHtml(job.plan.tile.join('×')+' → '+deviations.join(' / '))}</small>` : ''}
            <section>${accept ? `<button data-tile="accept">${t('accept')}</button>` : ''}<button data-tile="${action}" ${job.cancelled ? 'disabled':''}>${t(accept?'regenerate':action)}</button>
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
            if(action==='again' && !confirm(t('confirm'))) return;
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
