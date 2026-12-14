// 分层 SVG 结果查看器：把 SVG 顶层 <g> 分组列成图层，支持显隐预览与导出当前显示的 SVG。
// 只做视图与导出，不改画布节点数据，也不参与合并/PSD 导出；SVG 内容全部在浏览器内解析。
(function(){
    'use strict';

    var ui = null;
    var state = null;
    var textCache = new Map();
    var openSeq = 0;
    var XLINK_NS = 'http://www.w3.org/1999/xlink';

    function t(key){
        return typeof tr === 'function' ? tr(key) : key;
    }
    function tf(key, values){
        if(typeof trf === 'function') return trf(key, values);
        return Object.keys(values || {}).reduce((text, name) => text.split('{' + name + '}').join(String(values[name])), t(key));
    }
    function esc(value){
        return String(value == null ? '' : value).replace(/[&<>"']/g, ch => ({'&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;'}[ch]));
    }

    function isSvgMediaItem(item){
        const url = String(item?.url || '').split('?')[0].split('#')[0];
        return /\.svg$/i.test(url);
    }

    function friendlyName(id, index){
        const raw = String(id || '').trim();
        const stem = raw.replace(/^layer[-_]?/i, '').replace(/[-_]+/g, ' ').trim();
        const key = stem.toLowerCase();
        if(!key) return tf('smart.svgLayers.layerN', {n:index + 1});
        if(/^(bg|background)$/.test(key)) return t('smart.svgLayers.background');
        if(/subtitle|sub[-_ ]?title/.test(key)) return t('smart.svgLayers.subtitleLayer');
        if(/title/.test(key)) return t('smart.svgLayers.titleLayer');
        if(/text|caption/.test(key)) return t('smart.svgLayers.text');
        if(/subject|character|object|main/.test(key)) return t('smart.svgLayers.subject');
        return stem.replace(/\b\w/g, ch => ch.toUpperCase());
    }

    // 只留纯展示内容：脚本、外链引用、事件属性和远程字体都去掉，避免画布加载第三方资源。
    function sanitize(root){
        const blocked = new Set(['script', 'foreignobject', 'iframe', 'object', 'embed', 'audio', 'video', 'canvas']);
        root.querySelectorAll('*').forEach(el => {
            if(blocked.has(String(el.localName || '').toLowerCase())) el.remove();
        });
        const clean = el => {
            Array.from(el.attributes || []).forEach(attr => {
                const name = String(attr.name || '').toLowerCase();
                if(name.startsWith('on')){
                    el.removeAttribute(attr.name);
                    return;
                }
                if(name === 'xlink:href'){
                    const value = String(attr.value || '').trim();
                    if(!/^(#|data:image\/)/i.test(value)) el.removeAttributeNS(XLINK_NS, 'href');
                    return;
                }
                if(name === 'href'){
                    const value = String(attr.value || '').trim();
                    if(!/^(#|data:image\/)/i.test(value)) el.removeAttribute('href');
                    return;
                }
                if(name === 'style' && /url\(\s*['"]?https?:/i.test(attr.value || '')) el.removeAttribute('style');
            });
            if(String(el.localName || '').toLowerCase() === 'style'){
                el.textContent = String(el.textContent || '')
                    .replace(/@import[^;]*;?/gi, '')
                    .replace(/url\(\s*['"]?https?:[^)]*\)/gi, 'none');
            }
        };
        clean(root);
        root.querySelectorAll('*').forEach(clean);
    }

    function parseSvg(text){
        const doc = new DOMParser().parseFromString(String(text || ''), 'image/svg+xml');
        if(doc.getElementsByTagName('parsererror').length) throw new Error('svg parse error');
        const root = doc.documentElement;
        if(!root || String(root.localName || '').toLowerCase() !== 'svg') throw new Error('svg root missing');
        sanitize(root);
        return root;
    }

    function collectRefs(node, refs){
        if(!node) return;
        const scan = el => {
            Array.from(el.attributes || []).forEach(attr => {
                const value = String(attr.value || '');
                if(attr.localName === 'href' && value.charAt(0) === '#') refs.add(value.slice(1));
                const re = /url\(\s*['"]?#([^)'"]+)/g;
                let match;
                while((match = re.exec(value))) refs.add(match[1]);
            });
        };
        scan(node);
        node.querySelectorAll?.('*').forEach(scan);
    }

    // 缩略图按图层裁剪 defs：只保留该层用到的 use/filter 资源，
    // 否则每一层都要把整份内嵌位图再序列化一遍（单张 2-3MB）。
    function pruneDefs(clone, keepEl){
        const defs = Array.from(clone.children).find(el => el.localName === 'defs');
        if(!defs) return;
        const children = Array.from(defs.children);
        const refs = new Set();
        const kept = new Set();
        collectRefs(keepEl, refs);
        const queue = Array.from(refs);
        while(queue.length){
            const id = queue.pop();
            if(!id || kept.has(id)) continue;
            kept.add(id);
            const target = children.find(el => el.getAttribute('id') === id);
            if(!target) continue;
            const before = refs.size;
            collectRefs(target, refs);
            if(refs.size !== before){
                refs.forEach(ref => { if(!kept.has(ref)) queue.push(ref); });
            }
        }
        children.forEach(el => {
            const id = el.getAttribute('id');
            if(id && !kept.has(id)) el.remove();
        });
    }

    function thumbUrlFor(index){
        const root = state?.sourceRoot;
        const sourceEl = state?.sourceGroups?.[index];
        if(!root || !sourceEl) return '';
        const clone = root.cloneNode(true);
        const groups = Array.from(clone.children).filter(el => el.localName === 'g');
        groups.forEach((el, groupIndex) => { if(groupIndex !== index) el.remove(); });
        pruneDefs(clone, groups[index]);
        clone.removeAttribute('width');
        clone.removeAttribute('height');
        // 缩略图按图层内容包围盒裁切；不然整画布 1024×1024 缩成 40px 后，
        // 文字/小物件几乎看不见（表现为一排空棋盘格）。
        const box = state.layers?.[index]?.bbox;
        if(box){
            const pad = Math.max(2, Math.max(box.width, box.height) * 0.06);
            clone.setAttribute('viewBox', `${box.x - pad} ${box.y - pad} ${box.width + pad * 2} ${box.height + pad * 2}`);
        }
        return URL.createObjectURL(new Blob([new XMLSerializer().serializeToString(clone)], {type:'image/svg+xml'}));
    }

    function ensureUi(){
        if(ui?.modal?.isConnected) return ui;
        const modal = document.createElement('div');
        modal.className = 'svg-layers-modal';
        modal.innerHTML = `
            <div class="svg-layers-panel" role="dialog" aria-modal="true" aria-labelledby="svgLayersTitle">
                <div class="svg-layers-head">
                    <span class="svg-layers-head-icon"><i data-lucide="layers"></i></span>
                    <div class="svg-layers-head-text">
                        <strong id="svgLayersTitle">${esc(t('smart.svgLayers.title'))}</strong>
                        <span data-svg-layers-sub></span>
                    </div>
                    <button type="button" class="svg-layers-close" data-svg-layers-close title="${esc(t('smart.svgLayers.close'))}" aria-label="${esc(t('smart.svgLayers.close'))}"><i data-lucide="x"></i></button>
                </div>
                <div class="svg-layers-body">
                    <div class="svg-layers-stage" data-svg-layers-stage></div>
                    <div class="svg-layers-side">
                        <div class="svg-layers-side-head" data-svg-layers-side-head></div>
                        <div class="svg-layers-list" data-svg-layers-list></div>
                        <div class="svg-layers-foot">
                            <span class="svg-layers-hint">${esc(t('smart.svgLayers.exportHint'))}</span>
                            <button type="button" class="svg-layers-btn" data-svg-layers-show-all>${esc(t('smart.svgLayers.showAll'))}</button>
                            <button type="button" class="svg-layers-btn primary" data-svg-layers-export>${esc(t('smart.svgLayers.exportSvg'))}</button>
                        </div>
                    </div>
                </div>
            </div>`;
        document.body.appendChild(modal);
        ui = {
            modal,
            subEl: modal.querySelector('[data-svg-layers-sub]'),
            stage: modal.querySelector('[data-svg-layers-stage]'),
            sideHead: modal.querySelector('[data-svg-layers-side-head]'),
            list: modal.querySelector('[data-svg-layers-list]'),
        };
        modal.addEventListener('click', event => { if(event.target === modal) close(); });
        modal.querySelector('[data-svg-layers-close]').addEventListener('click', close);
        modal.querySelector('[data-svg-layers-show-all]').addEventListener('click', () => {
            (state?.layers || []).forEach((layer, index) => setVisible(index, true));
        });
        modal.querySelector('[data-svg-layers-export]').addEventListener('click', exportSvg);
        ui.list.addEventListener('click', event => {
            const eye = event.target.closest?.('[data-svg-layer-eye]');
            if(!eye) return;
            const index = Number(eye.dataset.svgLayerEye);
            const layer = state?.layers?.[index];
            if(layer) setVisible(index, !layer.visible);
        });
        document.addEventListener('keydown', event => {
            if(event.key === 'Escape' && ui?.modal?.classList.contains('open')) close();
        });
        if(window.lucide) window.lucide.createIcons();
        return ui;
    }

    function renderRows(){
        const layers = state?.layers || [];
        if(!layers.length){
            ui.list.innerHTML = `<div class="svg-layers-empty">${esc(t('smart.svgLayers.noLayers'))}</div>`;
            return;
        }
        // 顶层在前：SVG 子元素顺序是自底向上的。
        ui.list.innerHTML = layers.map((_, index) => index).reverse().map(index => {
            const layer = layers[index];
            return `<div class="svg-layers-row" data-svg-layer-row="${index}" aria-pressed="true">
                <span class="svg-layers-thumb" data-svg-layer-thumb="${index}"></span>
                <span class="svg-layers-name" title="${esc(layer.id || layer.name)}">${esc(layer.name)}</span>
                <button type="button" class="svg-layers-eye" data-svg-layer-eye="${index}" title="${esc(t('smart.svgLayers.toggle'))}"><i data-lucide="eye"></i></button>
            </div>`;
        }).join('');
        if(window.lucide) window.lucide.createIcons();
    }

    function fillThumbs(){
        let index = 0;
        const step = () => {
            if(!ui?.modal?.classList.contains('open') || !state?.layers?.length) return;
            if(index >= state.layers.length) return;
            const current = index++;
            const holder = ui.list.querySelector(`[data-svg-layer-thumb="${current}"]`);
            if(holder && !holder.firstChild){
                try{
                    const url = thumbUrlFor(current);
                    if(url){
                        holder.innerHTML = `<img src="${url}" alt="" draggable="false">`;
                        state.blobUrls.push(url);
                    }
                }catch(error){ /* 单层缩略图失败不影响其它层 */ }
            }
            setTimeout(step, 16);
        };
        setTimeout(step, 16);
    }

    function setVisible(index, visible){
        const layer = state?.layers?.[index];
        if(!layer) return;
        layer.visible = Boolean(visible);
        if(layer.stageEl) layer.stageEl.style.display = layer.visible ? '' : 'none';
        const row = ui.list.querySelector(`[data-svg-layer-row="${index}"]`);
        if(!row) return;
        row.classList.toggle('off', !layer.visible);
        row.setAttribute('aria-pressed', layer.visible ? 'true' : 'false');
        const eye = row.querySelector('[data-svg-layer-eye]');
        if(eye){
            eye.innerHTML = `<i data-lucide="${layer.visible ? 'eye' : 'eye-off'}"></i>`;
            if(window.lucide) window.lucide.createIcons();
        }
    }

    function revokeThumbs(){
        (state?.blobUrls || []).forEach(url => { try{ URL.revokeObjectURL(url); }catch(error){} });
        if(state) state.blobUrls = [];
    }

    function close(){
        openSeq += 1;
        revokeThumbs();
        state = null;
        if(!ui) return;
        ui.modal.classList.remove('open');
        ui.stage.innerHTML = '';
        ui.list.innerHTML = '';
        ui.subEl.textContent = '';
    }

    function exportSvg(){
        const root = state?.sourceRoot;
        if(!root) return;
        const clone = root.cloneNode(true);
        if(!clone.getAttribute('xmlns')) clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
        const groups = Array.from(clone.children).filter(el => el.localName === 'g');
        (state.layers || []).forEach((layer, index) => {
            if(!layer.visible && groups[index]) groups[index].setAttribute('display', 'none');
        });
        const text = `<?xml version="1.0" encoding="UTF-8"?>\n${new XMLSerializer().serializeToString(clone)}`;
        const blob = new Blob([text], {type:'image/svg+xml'});
        const raw = String(state.item?.name || fileNameFromUrl(state.url) || 'layers.svg');
        const stem = raw.replace(/\.svg$/i, '').replace(/[\\/:*?"<>|]+/g, '_').trim() || 'layers';
        const fileName = `${stem}_layers.svg`;
        if(typeof saveBlobWithPicker === 'function'){
            Promise.resolve(saveBlobWithPicker(blob, fileName, {description:'SVG', accept:{'image/svg+xml':['.svg']}})).catch(() => {});
            return;
        }
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = fileName;
        document.body.appendChild(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
    }

    function fileNameFromUrl(url){
        try{
            const clean = String(url || '').split('?')[0].split('#')[0];
            return decodeURIComponent(clean.split('/').pop() || '');
        }catch(error){ return ''; }
    }

    async function loadText(url){
        if(textCache.has(url)) return textCache.get(url);
        const response = await fetch(url, {credentials:'same-origin'});
        if(!response.ok) throw new Error('svg load failed');
        const text = await response.text();
        if(text.length > 20 * 1024 * 1024) throw new Error('svg too large');
        textCache.set(url, text);
        if(textCache.size > 8){
            const first = textCache.keys().next().value;
            textCache.delete(first);
        }
        return text;
    }

    async function openSvgLayersPanel(nodeId, index){
        const node = (typeof nodes !== 'undefined' ? nodes : []).find(item => item.id === nodeId);
        const item = node?.images?.[index];
        if(!item?.url || !isSvgMediaItem(item)) return;
        ensureUi();
        close();
        ui.modal.classList.add('open');
        ui.subEl.textContent = t('smart.svgLayers.loading');
        ui.sideHead.textContent = '';
        ui.list.innerHTML = '';
        ui.stage.innerHTML = `<div class="svg-layers-loading"><i data-lucide="loader-2"></i><span>${esc(t('smart.svgLayers.loading'))}</span></div>`;
        state = {url:item.url, item, sourceRoot:null, sourceGroups:[], stageRoot:null, layers:[], blobUrls:[]};
        const seq = ++openSeq;
        if(window.lucide) window.lucide.createIcons();
        try{
            const text = await loadText(item.url);
            if(seq !== openSeq) return;
            const sourceRoot = parseSvg(text);
            const stageRoot = document.importNode(sourceRoot, true);
            stageRoot.removeAttribute('width');
            stageRoot.removeAttribute('height');
            stageRoot.setAttribute('preserveAspectRatio', 'xMidYMid meet');
            const sourceGroups = Array.from(sourceRoot.children).filter(el => el.localName === 'g');
            const stageGroups = Array.from(stageRoot.children).filter(el => el.localName === 'g');
            state.sourceRoot = sourceRoot;
            state.sourceGroups = sourceGroups;
            state.stageRoot = stageRoot;
            // 先挂到页面上再量 getBBox：未渲染的 SVG 量不到内容尺寸，缩略图就裁不出来。
            ui.stage.replaceChildren(stageRoot);
            state.layers = stageGroups.map((stageEl, layerIndex) => {
                let bbox = null;
                try{
                    const box = stageEl.getBBox?.();
                    if(box && box.width > 0 && box.height > 0 && !stageEl.getAttribute('transform')){
                        bbox = {x:box.x, y:box.y, width:box.width, height:box.height};
                    }
                }catch(error){ /* 个别 SVG 不支持 getBBox，退回整画布视图 */ }
                return {
                    index: layerIndex,
                    id: String(sourceGroups[layerIndex]?.getAttribute('id') || ''),
                    name: friendlyName(sourceGroups[layerIndex]?.getAttribute('id'), layerIndex),
                    stageEl,
                    bbox,
                    visible: true,
                };
            });
            const count = state.layers.length;
            const summary = count ? tf('smart.svgLayers.subtitle', {n:count}) : t('smart.svgLayers.noLayers');
            ui.subEl.textContent = summary;
            ui.sideHead.textContent = count ? `${t('smart.psd.layerTag')} ${count}` : t('smart.svgLayers.noLayers');
            renderRows();
            fillThumbs();
        }catch(error){
            if(seq !== openSeq) return;
            ui.subEl.textContent = t('smart.svgLayers.loadFailed');
            ui.stage.innerHTML = `<div class="svg-layers-empty">${esc(t('smart.svgLayers.loadFailed'))}</div>`;
        }
        if(window.lucide) window.lucide.createIcons();
    }

    // 切换结果时节点只原地换图，不会整节点重渲染：标题栏的图层入口要跟着当前结果同步。
    function syncEntry(nodeEl, node){
        if(!nodeEl || !node) return;
        const label = nodeEl.querySelector('.node-role-label');
        if(!label) return;
        const images = Array.isArray(node.images) ? node.images : [];
        const index = Math.max(0, Math.min(images.length - 1, Number(node.activeImageIndex) || 0));
        const has = images.length > 0 && isSvgMediaItem(images[index]);
        label.classList.toggle('has-svg-layers', has);
        const existing = label.querySelector('[data-svg-layers-entry]');
        if(has && !existing){
            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'node-role-layers';
            button.dataset.svgLayersEntry = String(node.id || '');
            button.title = t('smart.svgLayers.action');
            button.setAttribute('aria-label', t('smart.svgLayers.action'));
            button.innerHTML = '<i data-lucide="layers"></i>';
            label.appendChild(button);
            if(window.lucide) window.lucide.createIcons();
        } else if(!has && existing){
            existing.remove();
        }
    }

    // 入口由节点标题栏动态生成，不再逐节点绑定事件：点击委托 + 捕获阶段挡掉节点拖动。
    document.addEventListener('mousedown', event => {
        if(event.target?.closest?.('[data-svg-layers-entry]')) event.stopPropagation();
    }, true);
    document.addEventListener('click', event => {
        const entry = event.target?.closest?.('[data-svg-layers-entry]');
        if(!entry) return;
        event.preventDefault();
        event.stopPropagation();
        const nodeId = String(entry.dataset.svgLayersEntry || '');
        const list = typeof nodes !== 'undefined' ? nodes : [];
        const node = list.find(item => item.id === nodeId);
        const index = Math.max(0, Math.min((node?.images || []).length - 1, Number(node?.activeImageIndex) || 0));
        openSvgLayersPanel(nodeId, index);
    }, true);

    window.isSvgMediaItem = isSvgMediaItem;
    window.openSvgLayersPanel = openSvgLayersPanel;
    window.syncSvgLayersEntry = syncEntry;
})();
