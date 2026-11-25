// canvas-list.js — Project Workspace.
// Two-pane: LEFT project list, RIGHT pannable/zoomable board of canvas cards.
// Self-contained; relies only on global fetch / StudioI18n / lucide.

/* ===== Small helpers (copied from the previous gate file) ===== */
function refreshIcons(){ if(window.lucide) lucide.createIcons(); }
function tr(key){ return window.StudioI18n ? StudioI18n.t(key) : key; }
function langIsEn(){ return window.StudioI18n?.lang?.() === 'en'; }
function escapeHtml(str){ return String(str == null ? '' : str).replace(/[&<>"']/g, s => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[s])); }
function escapeAttr(str){ return escapeHtml(str); }
function L(zh, en){ return langIsEn() ? en : zh; }
function compactLabel(fullZh, compactZh, en){ return window.innerWidth <= 760 ? L(compactZh, en) : L(fullZh, en); }
const CANVAS_LIST_PROJECT_KEY = 'canvasListCurrentProjectId';
let canvasStaticVersion = '';

function rememberedProjectId(){
    try {
        return new URLSearchParams(window.location.search).get('project') || localStorage.getItem(CANVAS_LIST_PROJECT_KEY) || 'default';
    } catch(e){
        return 'default';
    }
}

function rememberProjectId(pid){
    if(!pid) return;
    try { localStorage.setItem(CANVAS_LIST_PROJECT_KEY, pid); } catch(e){}
}

function formatCanvasTime(value){
    if(!value) return '--';
    const raw = Number(value);
    const time = raw < 10000000000 ? raw * 1000 : raw;
    const date = new Date(time);
    if(Number.isNaN(date.getTime())) return '--';
    return date.toLocaleString(langIsEn() ? 'en-US' : 'zh-CN', { month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit' });
}

function formatRelativeTime(value){
    if(!value) return L('刚刚','Just now');
    const raw = Number(value);
    const stamp = raw < 10000000000 ? raw * 1000 : raw;
    const seconds = Math.max(0, Math.floor((Date.now() - stamp) / 1000));
    if(seconds < 60) return L('刚刚','Just now');
    if(seconds < 3600) return L(`${Math.floor(seconds / 60)} 分钟前`,`${Math.floor(seconds / 60)}m ago`);
    if(seconds < 86400) return L(`${Math.floor(seconds / 3600)} 小时前`,`${Math.floor(seconds / 3600)}h ago`);
    if(seconds < 86400 * 30) return L(`${Math.floor(seconds / 86400)} 天前`,`${Math.floor(seconds / 86400)}d ago`);
    return formatCanvasTime(value);
}

function renderCanvasIcon(icon, size = 16){
    if(!icon || icon === '🧩') return `<i data-lucide="layers" style="width:${size}px;height:${size}px"></i>`;
    if(/[^\x00-\x7F]/.test(icon)) return escapeHtml(icon);
    return `<i data-lucide="${escapeHtml(icon)}" style="width:${size}px;height:${size}px"></i>`;
}

/* ===== DOM refs ===== */
const board = document.getElementById('board');
const boardWorld = document.getElementById('boardWorld');
const boardEmptyHint = document.getElementById('boardEmptyHint');
const boardProjectName = document.getElementById('boardProjectName');
const boardCanvasCount = document.getElementById('boardCanvasCount');
const projectListEl = document.getElementById('projectList');
const trashEntryBtn = document.getElementById('trashEntry');
const trashBadge = document.getElementById('trashBadge');
const trashPanel = document.getElementById('trashPanel');
const trashListEl = document.getElementById('trashList');
const trashCloseBtn = document.getElementById('trashClose');
const newProjectBtn = document.getElementById('newProjectBtn');
const newProjectRow = document.getElementById('newProjectRow');
const newProjectInput = document.getElementById('newProjectInput');
const newProjectConfirm = document.getElementById('newProjectConfirm');
const newProjectCancel = document.getElementById('newProjectCancel');
const newCanvasBtn = document.getElementById('newCanvasBtn');
const boardRefreshBtn = document.getElementById('boardRefresh');
const boardResetViewBtn = document.getElementById('boardResetView');
const pasteCanvasBtn = document.getElementById('pasteCanvasBtn');
const emptyCreateCanvasBtn = document.getElementById('emptyCreateCanvasBtn');
const statusEl = document.getElementById('boardStatus');
const workspace = document.getElementById('workspace');
const canvasSearchWrap = document.getElementById('canvasSearchWrap');
const canvasSearchToggle = document.getElementById('canvasSearchToggle');
const canvasSearchInput = document.getElementById('canvasSearchInput');
const studioSettingsBtn = document.getElementById('studioSettingsBtn');
const mobileProjectToggle = document.getElementById('mobileProjectToggle');
const mobileSidebarClose = document.getElementById('mobileSidebarClose');
const mobileSidebarBackdrop = document.getElementById('mobileSidebarBackdrop');
const projectDeleteModal = document.getElementById('projectDeleteModal');
const projectDeleteTitle = document.getElementById('projectDeleteTitle');
const projectDeleteSubtitle = document.getElementById('projectDeleteSubtitle');
const projectDeleteBody = document.getElementById('projectDeleteBody');
const projectDeleteWithCanvasesBtn = document.getElementById('projectDeleteWithCanvases');
const projectDeleteKeepBtn = document.getElementById('projectDeleteKeep');
const projectDeleteCancelBtn = document.getElementById('projectDeleteCancel');
const importCanvasBtn = document.getElementById('importCanvasBtn');
const importCanvasInput = document.getElementById('importCanvasInput');
const importCanvasModal = document.getElementById('importCanvasModal');
const importCanvasTitle = document.getElementById('importCanvasTitle');
const importCanvasSubtitle = document.getElementById('importCanvasSubtitle');
const importCanvasBody = document.getElementById('importCanvasBody');
const importCanvasTitleLabel = importCanvasModal?.querySelector('.ws-import-label');
const importCanvasTitleInput = document.getElementById('importCanvasTitleInput');
const importCanvasError = document.getElementById('importCanvasError');
const importCanvasConfirmBtn = document.getElementById('importCanvasConfirm');
const importCanvasCancelBtn = document.getElementById('importCanvasCancel');

/* ===== State ===== */
let projects = [];
let canvases = [];          // cards of the CURRENT project page(s) only
let deletedCanvases = [];
let currentProjectId = rememberedProjectId();
let pendingDeleteProjectId = null;
let statusTimer = null;
let clipboardCanvasId = null;   // 剪切的画布（切到别的项目后粘贴）
let clipboardCanvas = null;     // 该画布卡片的快照：切项目后本页已不含它
let canvasSearchQuery = '';
// Server-paged board: the workspace only ever holds one page of cards. Project
// badge/dialog numbers come from `canvasCounts`, never from the loaded cards.
const CANVAS_PAGE_SIZE = 60;
let canvasPageOffset = 0;       // cards already loaded for the current query
let canvasPageTotal = 0;        // matches for the current project + query
let canvasHasMore = false;
let canvasPageLoading = false;
let canvasPageRequestId = 0;    // drops out-of-order responses
let canvasPageQuery = '';       // query the loaded page was fetched with
let canvasCounts = {};          // { project_id: { total, editable } }
let searchDebounceTimer = null;

// board viewport (mirrors smart-canvas math)
const viewport = { x: 0, y: 0, scale: 1 };
const MIN_SCALE = 0.3, MAX_SCALE = 2;

/* ===== Status toast ===== */
function setStatus(text){
    if(!statusEl) return;
    if(!text){ statusEl.classList.remove('show'); return; }
    statusEl.textContent = text;
    statusEl.classList.add('show');
    clearTimeout(statusTimer);
    statusTimer = setTimeout(() => statusEl.classList.remove('show'), 2200);
}

/* ===== Viewport math (mirrors smart-canvas.js) ===== */
function applyViewport(){
    boardWorld.style.transform = `translate(${viewport.x}px, ${viewport.y}px) scale(${viewport.scale})`;
    board.style.backgroundSize = `${120 * viewport.scale}px ${120 * viewport.scale}px, ${120 * viewport.scale}px ${120 * viewport.scale}px, ${24 * viewport.scale}px ${24 * viewport.scale}px`;
    board.style.backgroundPosition = `${viewport.x}px ${viewport.y}px, ${viewport.x}px ${viewport.y}px, ${viewport.x}px ${viewport.y}px`;
}
function screenToWorld(clientX, clientY){
    const rect = board.getBoundingClientRect();
    return {
        x: (clientX - rect.left - viewport.x) / viewport.scale,
        y: (clientY - rect.top - viewport.y) / viewport.scale
    };
}
function boardCenterWorld(){
    return {
        x: (board.clientWidth / 2 - viewport.x) / viewport.scale,
        y: (board.clientHeight / 2 - viewport.y) / viewport.scale
    };
}
function resetView(){
    const cards = Array.from(boardWorld.querySelectorAll('.ws-card'));
    if(!cards.length){
        viewport.x = 0; viewport.y = 0; viewport.scale = 1; applyViewport();
        return;
    }
    const bounds = cards.reduce((acc, el) => {
        const x = parseFloat(el.style.left) || 0;
        const y = parseFloat(el.style.top) || 0;
        const w = el.offsetWidth || 248;
        const h = el.offsetHeight || 150;
        acc.minX = Math.min(acc.minX, x);
        acc.minY = Math.min(acc.minY, y);
        acc.maxX = Math.max(acc.maxX, x + w);
        acc.maxY = Math.max(acc.maxY, y + h);
        return acc;
    }, { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity });
    const padding = board.clientWidth < 640 ? 20 : 40;
    const width = Math.max(1, bounds.maxX - bounds.minX);
    const height = Math.max(1, bounds.maxY - bounds.minY);
    const fitScale = Math.min(1, (board.clientWidth - padding * 2) / width, (board.clientHeight - padding * 2) / height);
    viewport.scale = board.clientWidth < 640 ? 1 : Math.min(MAX_SCALE, Math.max(0.9, fitScale));
    const fitsX = width * viewport.scale <= board.clientWidth - padding * 2;
    const fitsY = height * viewport.scale <= board.clientHeight - padding * 2;
    viewport.x = Math.round((fitsX ? (board.clientWidth - width * viewport.scale) / 2 : padding) - bounds.minX * viewport.scale);
    viewport.y = Math.round((fitsY ? Math.max(padding, (board.clientHeight - height * viewport.scale) / 2) : padding) - bounds.minY * viewport.scale);
    applyViewport();
}

/* ===== Board pan & zoom ===== */
let panState = null;
function onBoardPanStart(e){
    if(e.button !== 0) return;
    if(e.target.closest('.ws-card') || e.target.closest('.ws-create-card') || e.target.closest('.ws-card-pop') || e.target.closest('button,input,textarea,select')) return;
    closeCardMenu();
    panState = { startX: e.clientX, startY: e.clientY, ox: viewport.x, oy: viewport.y, moved: false };
    board.classList.add('panning');
}
function onBoardPanMove(e){
    if(!panState) return;
    viewport.x = panState.ox + (e.clientX - panState.startX);
    viewport.y = panState.oy + (e.clientY - panState.startY);
    if(Math.abs(e.clientX - panState.startX) > 3 || Math.abs(e.clientY - panState.startY) > 3) panState.moved = true;
    applyViewport();
}
function onBoardPanEnd(){
    if(!panState) return;
    panState = null;
    board.classList.remove('panning');
}
function onBoardWheel(e){
    e.preventDefault();
    const rect = board.getBoundingClientRect();
    const px = e.clientX - rect.left, py = e.clientY - rect.top;
    // world point under cursor before zoom
    const wx = (px - viewport.x) / viewport.scale;
    const wy = (py - viewport.y) / viewport.scale;
    const factor = e.deltaY < 0 ? 1.1 : 1 / 1.1;
    const next = Math.min(MAX_SCALE, Math.max(MIN_SCALE, viewport.scale * factor));
    viewport.scale = next;
    // keep the same world point under the cursor
    viewport.x = px - wx * next;
    viewport.y = py - wy * next;
    applyViewport();
}

/* ===== Data loading ===== */
function currentProject(){ return projects.find(p => p.id === currentProjectId) || projects[0] || null; }
function canvasesInProject(pid){ return canvases.filter(c => (c.project || 'default') === pid); }

function canvasCountsFor(pid){
    const bucket = canvasCounts[pid];
    const total = Number(bucket?.total);
    return Number.isFinite(total) ? total : null;
}
function canvasEditableCountFor(pid){
    const bucket = canvasCounts[pid];
    const editable = Number(bucket?.editable);
    return Number.isFinite(editable) ? editable : null;
}
function adjustCanvasCounts(pid, delta, editableDelta){
    if(!pid) return;
    const bucket = canvasCounts[pid] || (canvasCounts[pid] = { total: 0, editable: 0 });
    bucket.total = Math.max(0, Number(bucket.total || 0) + Number(delta || 0));
    if(editableDelta) bucket.editable = Math.max(0, Number(bucket.editable || 0) + Number(editableDelta));
}

function buildCanvasPageUrl(pid, offset, query){
    const params = new URLSearchParams();
    params.set('project_id', pid || 'default');
    params.set('limit', String(CANVAS_PAGE_SIZE));
    params.set('offset', String(Math.max(0, Number(offset) || 0)));
    if(query) params.set('q', query);
    return `/api/canvases?${params.toString()}`;
}

// One page of the active project. `reset:false` appends (load more / 无限滚动).
// Only this page's cards live in `canvases`; all badge and dialog numbers come
// from the server's per-project `counts`, so they stay correct while paging.
async function loadBoardPage(options){
    const opts = options || {};
    const reset = opts.reset !== false;
    const pid = opts.projectId || currentProjectId;
    const query = opts.query != null ? opts.query : canvasSearchQuery;
    const offset = reset ? 0 : canvasPageOffset;
    const requestId = ++canvasPageRequestId;
    canvasPageLoading = true;
    if(reset){
        canvases = [];
        canvasPageOffset = 0;
        canvasPageTotal = 0;
        canvasHasMore = false;
        canvasPageQuery = '';
        renderBoard();
    }
    try {
        const res = await fetch(buildCanvasPageUrl(pid, offset, query));
        if(!res.ok) throw new Error('canvas page failed');
        const data = await res.json();
        if(requestId !== canvasPageRequestId) return;   // a newer request won
        const incoming = Array.isArray(data.canvases) ? data.canvases : [];
        if(reset){
            canvases = incoming;
            canvasPageQuery = (query || '').trim();
        } else {
            const seen = new Set(canvases.map(c => c.id));
            canvases = canvases.concat(incoming.filter(c => !seen.has(c.id)));
        }
        canvasPageOffset = Number(data.offset || offset) + incoming.length;
        canvasPageTotal = Number(data.total || canvases.length);
        // An empty page must stop paging even if the server still reports has_more,
        // otherwise auto-fill would loop forever on the same offset.
        canvasHasMore = Boolean(data.has_more) && incoming.length > 0;
        if(data.counts && typeof data.counts === 'object') canvasCounts = data.counts;
    } catch(e){
        console.error(e);
        setStatus(L('画布列表加载失败','Failed to load canvases'));
    } finally {
        if(requestId === canvasPageRequestId){
            canvasPageLoading = false;
            renderProjects();
            renderBoard();
            maybeFillBoard();
        }
    }
}

// Auto-fill: keep pulling pages while the board still has room to scroll.
// Called after every render that could leave the viewport half empty, so a small
// screen is never stuck with a short page and a "load more" tile it cannot see.
function maybeFillBoard(){
    if(!canvasHasMore || canvasPageLoading) return;
    if(board.scrollHeight > board.clientHeight + 8) return;
    loadBoardPage({ reset: false });
}

async function loadAll(){
    try {
        const [pRes, appInfoRes] = await Promise.all([
            fetch('/api/projects'),
            fetch('/api/app-info', { cache:'no-store' }).catch(() => null)
        ]);
        const pData = pRes.ok ? await pRes.json() : { projects: [] };
        const appInfo = appInfoRes?.ok ? await appInfoRes.json().catch(() => ({})) : {};
        canvasStaticVersion = String(appInfo.canvas_static_version || appInfo.version || 'current');
        projects = (pData.projects || []).slice().sort((a, b) => (a.order || 0) - (b.order || 0));
        if(!projects.length) projects = [{ id: 'default', name: L('默认项目','Default'), order: 0, canvas_count: 0 }];
        // pick first project (prefer default / order 0)
        if(!projects.find(p => p.id === currentProjectId)){
            const def = projects.find(p => p.id === 'default') || projects.slice().sort((a, b) => (a.order || 0) - (b.order || 0))[0];
            currentProjectId = def ? def.id : 'default';
        }
        rememberProjectId(currentProjectId);
        // Sidebar first (cheap), then only the active project's first page.
        renderProjects();
        await loadBoardPage({ reset: true });
        maybeFillBoard();
        refreshTrashCount();
    } catch(e){
        console.error(e);
        setStatus(L('加载失败','Load failed'));
    }
}

function projectCanvasCount(pid){
    // Whole-project number from the server; the local cards are only one page.
    const counted = canvasCountsFor(pid);
    if(counted != null) return counted;
    if(pid === currentProjectId && canvasPageTotal) return canvasPageTotal;
    const p = projects.find(x => x.id === pid);
    return p?.canvas_count || canvasesInProject(pid).length;
}

/* ===== Project sidebar rendering ===== */
function renderProjects(){
    projectListEl.innerHTML = '';
    projects.forEach(p => {
        const row = document.createElement('div');
        row.className = 'ws-project-row' + (p.id === currentProjectId ? ' active' : '');
        row.dataset.projectId = p.id;
        const count = projectCanvasCount(p.id);
        const isDefault = p.id === 'default';
        row.innerHTML = `
            <span class="ws-project-icon"><i data-lucide="${isDefault ? 'folder' : 'folder-open'}" class="w-4 h-4"></i></span>
            <span class="ws-project-name">${escapeHtml(p.name)}</span>
            <span class="ws-project-count">${count}</span>
            <span class="ws-project-actions">
                <button class="ws-proj-act rename" type="button" title="${L('重命名','Rename')}" aria-label="${L('重命名','Rename')}"><i data-lucide="pencil" class="w-3.5 h-3.5"></i></button>
                ${isDefault ? '' : `<button class="ws-proj-act del" type="button" title="${L('删除','Delete')}" aria-label="${L('删除','Delete')}"><i data-lucide="trash-2" class="w-3.5 h-3.5"></i></button>`}
            </span>`;
        row.onclick = e => {
            if(e.target.closest('.ws-proj-act')) return;
            selectProject(p.id);
        };
        const renameBtn = row.querySelector('.ws-proj-act.rename');
        if(renameBtn) renameBtn.onclick = e => { e.stopPropagation(); startProjectRename(p.id, row); };
        const delBtn = row.querySelector('.ws-proj-act.del');
        if(delBtn) delBtn.onclick = e => { e.stopPropagation(); openProjectDeleteDialog(p.id); };
        projectListEl.appendChild(row);
    });
    refreshIcons();
}

function selectProject(pid){
    if(pid === currentProjectId && !trashPanel.classList.contains('active')) return;
    currentProjectId = pid;
    rememberProjectId(pid);
    closeTrashView();
    canvasSearchQuery = '';
    if(canvasSearchInput) canvasSearchInput.value = '';
    renderProjects();
    // Cards are paged per project, so switching projects must fetch its first page.
    loadBoardPage({ reset: true });
}

function startProjectRename(pid, row){
    const p = projects.find(x => x.id === pid);
    if(!p) return;
    const nameEl = row.querySelector('.ws-project-name');
    if(!nameEl || nameEl.querySelector('input')) return;
    const input = document.createElement('input');
    input.type = 'text'; input.maxLength = 60; input.value = p.name;
    input.className = 'ws-project-name-input';
    nameEl.replaceWith(input);
    input.focus(); input.select();
    input.onclick = e => e.stopPropagation();
    let done = false;
    const finish = commit => {
        if(done) return; done = true;
        const v = input.value.trim();
        if(commit && v && v !== p.name) renameProject(pid, v);
        else renderProjects();
    };
    input.onblur = () => finish(true);
    input.onkeydown = e => {
        e.stopPropagation();
        if(e.key === 'Enter'){ e.preventDefault(); finish(true); }
        if(e.key === 'Escape'){ e.preventDefault(); finish(false); }
    };
}

/* ===== Project CRUD ===== */
function openNewProject(){
    newProjectRow.classList.add('active');
    newProjectInput.value = '';
    newProjectInput.focus();
}
function closeNewProject(){
    newProjectRow.classList.remove('active');
    newProjectInput.value = '';
}
async function createProject(){
    const name = newProjectInput.value.trim() || L('新项目','New project');
    closeNewProject();
    try {
        const res = await fetch('/api/projects', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name })
        });
        if(!res.ok) throw new Error('create project failed');
        const data = await res.json();
        const proj = data.project;
        if(proj){
            projects.push(proj);
            projects.sort((a, b) => (a.order || 0) - (b.order || 0));
            selectProject(proj.id);
            renderProjects();
        }
    } catch(e){
        console.error(e); setStatus(L('创建项目失败','Create project failed'));
    }
}
async function renameProject(pid, name){
    const p = projects.find(x => x.id === pid);
    if(p) p.name = name;
    renderProjects();
    if(pid === currentProjectId) updateBoardHeader();
    try {
        const res = await fetch(`/api/projects/${encodeURIComponent(pid)}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name })
        });
        if(!res.ok) throw new Error('rename project failed');
    } catch(e){ console.error(e); setStatus(L('重命名失败','Rename failed')); loadAll(); }
}
/* ===== Delete project (modal asks what happens to its canvases) ===== */
function projectTrashableCount(pid){
    // The server only trashes canvases this user may edit; mirror that here so the
    // dialog never promises more than the DELETE request will actually do.
    // Once cards are paged, the loaded slice is not the whole project, so the
    // authoritative per-project numbers come from the list response.
    const counted = canvasEditableCountFor(pid);
    if(counted != null) return counted;
    return canvasesInProject(pid).filter(c => ['owner', 'editor'].includes(c.sharing?.role)).length;
}

function paintProjectDeleteDialog(){
    const pid = pendingDeleteProjectId;
    const p = projects.find(x => x.id === pid);
    if(!p) return;
    const total = projectCanvasCount(pid);
    const removable = projectTrashableCount(pid);
    const blocked = total - removable;
    projectDeleteTitle.textContent = L(`删除项目「${p.name}」？`, `Delete project "${p.name}"?`);
    projectDeleteSubtitle.textContent = total
        ? L(`该项目下有 ${total} 张画布`, `${total} canvas${total === 1 ? '' : 'es'} in this project`)
        : '';
    // The body already states "no canvases"; a second identical line reads as a bug.
    projectDeleteSubtitle.style.display = total ? '' : 'none';
    projectDeleteBody.innerHTML = total
        ? `<p>${L('请选择如何处理项目下的画布：','Choose what happens to the canvases in this project:')}</p>
           <ul class="ws-modal-list">
               <li><strong>${L('一起删除（移入回收站）','Delete together (move to Trash)')}</strong>${L('画布与项目一起删除，30 天内可从回收站恢复。','Canvases are deleted with the project and stay recoverable in Trash for 30 days.')}</li>
               <li><strong>${L('仅删除项目','Delete the project only')}</strong>${L('画布保留，并移回默认项目。','Canvases are kept and moved back to the Default project.')}</li>
           </ul>
           ${blocked ? `<p>${L(`其中 ${blocked} 张你只有查看权限，只会移回默认项目。`, `${blocked} of them are read-only for you and will only be moved to Default.`)}</p>` : ''}`
        : `<p>${L('该项目下没有画布，删除后不可恢复。','This project has no canvases. Deleting it cannot be undone.')}</p>`;
    projectDeleteWithCanvasesBtn.style.display = removable ? '' : 'none';
    projectDeleteWithCanvasesBtn.textContent = L(`删除项目并移入回收站（${removable} 张画布）`, `Delete project and Trash ${removable} canvas${removable === 1 ? '' : 'es'}`);
    projectDeleteKeepBtn.textContent = total
        ? L('仅删除项目（画布移回默认项目）', 'Delete project only (keep canvases)')
        : L('删除项目', 'Delete project');
    // With no canvases there is no safe path left, so the only action is destructive.
    projectDeleteKeepBtn.classList.toggle('danger', !total);
    projectDeleteCancelBtn.textContent = L('取消', 'Cancel');
}

function openProjectDeleteDialog(pid){
    if(!projects.find(x => x.id === pid)) return;
    pendingDeleteProjectId = pid;
    paintProjectDeleteDialog();
    projectDeleteModal.classList.add('active');
    projectDeleteModal.setAttribute('aria-hidden', 'false');
    refreshIcons();
    projectDeleteCancelBtn.focus();
}

function closeProjectDeleteDialog(){
    pendingDeleteProjectId = null;
    projectDeleteModal.classList.remove('active');
    projectDeleteModal.setAttribute('aria-hidden', 'true');
}

async function confirmDeleteProject(withCanvases){
    const pid = pendingDeleteProjectId;
    if(!pid) return;
    closeProjectDeleteDialog();
    try {
        const url = `/api/projects/${encodeURIComponent(pid)}${withCanvases ? '?with_canvases=true' : ''}`;
        const res = await fetch(url, { method: 'DELETE' });
        if(!res.ok) throw new Error('delete project failed');
        const data = await res.json().catch(() => ({}));
        if(currentProjectId === pid) currentProjectId = 'default';
        rememberProjectId(currentProjectId);
        await loadAll();   // re-read projects/canvases/trash so counts and cards are exact
        if(!withCanvases) return;
        const trashed = Number(data.trashed || 0);
        const skipped = Number(data.skipped || 0);
        setStatus(skipped
            ? L(`${trashed} 张画布已移入回收站，${skipped} 张无编辑权限已保留在默认项目`, `${trashed} canvas(es) moved to Trash; ${skipped} kept in Default without edit permission`)
            : L(`${trashed} 张画布已移入回收站`, `${trashed} canvas(es) moved to Trash`));
    } catch(e){
        console.error(e);
        setStatus(L('删除项目失败','Delete project failed'));
        loadAll();
    }
}

/* ===== Board rendering ===== */
function updateBoardHeader(){
    const p = currentProject();
    boardProjectName.textContent = p ? p.name : L('默认项目','Default');
    // Whole-project count; while searching, the number of matches is what matters.
    const searching = canvasSearchQuery.trim() !== '';
    boardCanvasCount.textContent = String((searching ? canvasPageTotal : projectCanvasCount(currentProjectId)) || 0);
}

function buildLoadMoreTile(){
    const tile = document.createElement('button');
    tile.className = 'ws-new-canvas-tile ws-load-more-tile';
    tile.type = 'button';
    const remaining = Math.max(0, canvasPageTotal - canvasPageOffset);
    tile.innerHTML = `<span class="ws-new-canvas-content"><span class="ws-new-canvas-icon"><i data-lucide="chevrons-down"></i></span><strong>${L('加载更多','Load more')}</strong><span>${L(`还有 ${remaining} 张画布`, `${remaining} more canvas${remaining === 1 ? '' : 'es'}`)}</span></span>`;
    tile.onclick = () => loadBoardPage({ reset: false });
    return tile;
}

function renderBoard(){
    updateBoardHeader();
    const sorted = items => items.slice().sort((a, b) => {
        const pinned = Number(Boolean(b.pinned)) - Number(Boolean(a.pinned));
        return pinned || Number(b.updated_at || b.created_at || 0) - Number(a.updated_at || a.created_at || 0);
    });
    // The server already filtered by project + query. Only fall back to a local
    // title filter while the typed query is newer than the loaded page, so typing
    // narrows the visible cards immediately instead of waiting for the round trip.
    const liveQuery = canvasSearchQuery.trim();
    let smartItems = sorted(canvasesInProject(currentProjectId));
    if(liveQuery && canvasPageQuery !== liveQuery){
        const lowered = liveQuery.toLocaleLowerCase();
        smartItems = smartItems.filter(c => String(c.title || '').toLocaleLowerCase().includes(lowered));
    }
    boardWorld.innerHTML = '';
    const grid = document.createElement('section');
    grid.className = 'ws-cover-grid';
    const create = document.createElement('button');
    create.className = 'ws-new-canvas-tile';
    create.type = 'button';
    create.innerHTML = `<span class="ws-new-canvas-content"><span class="ws-new-canvas-icon"><i data-lucide="plus"></i></span><strong>${L('新建画布','New canvas')}</strong><span>${L('从空白智能画布开始','Start from a blank smart canvas')}</span></span>`;
    create.onclick = () => openCreateCard();
    grid.appendChild(create);
    smartItems.forEach(c => grid.appendChild(buildCard(c)));
    if(canvasHasMore) grid.appendChild(buildLoadMoreTile());
    boardWorld.appendChild(grid);
    if(canvasPageLoading && !smartItems.length){
        const loading = document.createElement('div');
        loading.className = 'ws-board-loading';
        loading.innerHTML = `<span class="ws-board-spinner"></span><span>${L('正在加载画布…','Loading canvases…')}</span>`;
        boardWorld.appendChild(loading);
    }
    if(liveQuery && !smartItems.length && !canvasPageLoading){
        const empty = document.createElement('div');
        empty.className = 'ws-filter-empty';
        empty.innerHTML = `<i data-lucide="search-x"></i><span>${L('没有匹配的画布','No matching canvases')}</span>`;
        boardWorld.appendChild(empty);
    }
    boardEmptyHint.classList.add('hidden');
    updatePasteBtn();
    refreshIcons();
}

function buildCard(c){
    const card = document.createElement('article');
    card.className = 'ws-card'
        + (String(c.color || '').trim() ? ' cc-marked' : '')
        + (clipboardCanvasId === c.id ? ' cut' : '');
    card.dataset.canvasId = c.id;
    const cover = String(c.cover_url || '').trim();
    const role = c.sharing?.role || 'viewer';
    const roleLabel = c.sharing?.ownership_state === 'unclaimed' ? L('待认领','Unclaimed') : ({owner:L('所有者','Owner'),editor:L('可编辑','Can edit'),viewer:L('只读','Read only')}[role] || L('只读','Read only'));
    card.innerHTML = `
        <div class="ws-card-cover ${cover ? 'has-cover' : ''}">
            ${cover ? `<img src="${escapeAttr(cover)}" alt="" loading="lazy">` : ''}
            <div class="ws-card-cover-empty"><i data-lucide="wand-sparkles"></i></div>
            ${c.pinned ? `<span class="ws-card-pin"><i data-lucide="pin"></i></span>` : ''}
        </div>
        <div class="ws-card-body">
            <div class="ws-card-title">${escapeHtml(c.title)}</div>
            <button class="ws-card-menu" type="button" title="${L('更多','More')}" aria-label="${L('更多','More')}" aria-haspopup="menu" aria-expanded="false"><i data-lucide="more-horizontal"></i></button>
            <div class="ws-card-meta">
                <span class="ws-card-access"><i data-lucide="${role === 'owner' ? 'crown' : role === 'editor' ? 'pencil' : c.sharing?.ownership_state === 'unclaimed' ? 'hand' : 'eye'}"></i>${escapeHtml(roleLabel)}</span>
                <span class="ws-card-nodes">${(c.node_count != null ? c.node_count : 0)} ${L('节点','nodes')}</span>
                <span class="ws-card-meta-dot"></span>
                <span class="ws-card-time">${formatRelativeTime(c.updated_at || c.created_at)}</span>
            </div>
        </div>
        <div class="ws-card-delete-confirm">
            <div class="ws-card-delete-title">${L('移入回收站？','Move to trash?')}</div>
            <div class="ws-card-delete-actions">
                <button class="ws-card-delete-yes" type="button">${L('删除','Delete')}</button>
                <button class="ws-card-delete-no" type="button">${L('取消','Cancel')}</button>
            </div>
        </div>`;
    card.onclick = e => {
        if(e.target.closest('button,.ws-card-delete-confirm,.ws-card-title-input')) return;
        openCanvas(c);
    };
    const menuBtn = card.querySelector('.ws-card-menu');
    if(menuBtn){
        menuBtn.onmousedown = e => e.stopPropagation();
        menuBtn.onclick = e => { e.stopPropagation(); openCardMenu(c.id, menuBtn); };
    }
    card.querySelector('img')?.addEventListener('error', event => {
        event.currentTarget.remove();
        card.querySelector('.ws-card-cover')?.classList.remove('has-cover');
    });
    card.querySelector('.ws-card-delete-confirm').onmousedown = e => e.stopPropagation();
    card.querySelector('.ws-card-delete-yes').onclick = e => { e.stopPropagation(); deleteCanvas(c.id); };
    card.querySelector('.ws-card-delete-no').onclick = e => { e.stopPropagation(); card.classList.remove('confirming-delete'); };
    return card;
}

/* ===== Card drag vs click ===== */
function attachCardDrag(card, c){
    card.addEventListener('mousedown', e => {
        if(e.button !== 0) return;
        if(e.target.closest('.ws-card-menu')) return;
        if(e.target.closest('.ws-card-delete-confirm')) return;
        if(card.querySelector('.ws-card-title-input')) return; // editing title
        e.stopPropagation();
        closeCardMenu();
        const startWorld = screenToWorld(e.clientX, e.clientY);
        const origX = c.board_x || 0, origY = c.board_y || 0;
        let moved = false;
        const onMove = ev => {
            const w = screenToWorld(ev.clientX, ev.clientY);
            const dx = w.x - startWorld.x, dy = w.y - startWorld.y;
            if(!moved && (Math.abs(dx * viewport.scale) > 5 || Math.abs(dy * viewport.scale) > 5)){
                moved = true; card.classList.add('dragging');
            }
            if(moved){
                c.board_x = origX + dx; c.board_y = origY + dy;
                card.style.left = c.board_x + 'px';
                card.style.top = c.board_y + 'px';
            }
        };
        const onUp = () => {
            document.removeEventListener('mousemove', onMove);
            document.removeEventListener('mouseup', onUp);
            card.classList.remove('dragging');
            if(moved){
                persistMeta(c.id, { board_x: Math.round(c.board_x), board_y: Math.round(c.board_y) });
            } else {
                openCanvas(c);
            }
        };
        document.addEventListener('mousemove', onMove);
        document.addEventListener('mouseup', onUp);
    });
}

function openCanvas(c){
    const enc = encodeURIComponent(c.id);
    const project = encodeURIComponent(c.project || currentProjectId || 'default');
    // 同一套画布代码复用同一版本缓存；只有相关 HTML/JS/CSS/词条变化时，
    // 服务端给出的版本才会改变，从而避免更新后继续复用旧页面。
    const cacheVersion = encodeURIComponent(canvasStaticVersion || 'current');
    rememberProjectId(c.project || currentProjectId || 'default');
    window.location.href = `/static/smart-canvas.html?id=${enc}&project=${project}&v=${cacheVersion}`;
}

/* ===== Card create flow ===== */
let createCardEl = null;
function closeCreateCard(force=false){
    if(!force && createCardEl?.dataset.busy === '1') return;
    createCardEl?.remove();
    createCardEl = null;
}
function openCreateCard(){
    closeCreateCard();
    closeCardMenu();
    const projectName = currentProject()?.name || L('默认项目', 'Default');
    const safeProjectName = escapeHtml(projectName);
    const overlay = document.createElement('div');
    overlay.className = 'ws-create-overlay';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-labelledby', 'wsCreateCanvasTitle');
    overlay.innerHTML = `
        <form class="ws-create-card">
            <div class="ws-create-accent" aria-hidden="true"><i data-lucide="sparkles"></i></div>
            <div class="ws-create-kicker">${L('保存到当前项目','Save to current project')}</div>
            <div id="wsCreateCanvasTitle" class="ws-create-title">${L('新建智能画布','New smart canvas')}</div>
            <div class="ws-create-sub">${L(`创建后会显示在“${safeProjectName}”中，退出画布后仍可在这里找到。`, `It will appear in “${safeProjectName}” and remain available here when you leave the canvas.`)}</div>
            <label class="ws-create-label" for="wsCreateCanvasInput">${L('画布名称','Canvas name')}</label>
            <input id="wsCreateCanvasInput" class="ws-create-input" type="text" maxlength="80" autocomplete="off" placeholder="${L('智能画布名称（可留空）','Smart canvas name (optional)')}">
            <div class="ws-create-error" role="alert"></div>
            <div class="ws-create-actions">
                <button class="ws-create-cancel" type="button">${L('取消','Cancel')}</button>
                <button class="ws-create-confirm" type="submit">${L('创建并打开','Create and open')}</button>
            </div>
        </form>`;
    workspace.appendChild(overlay);
    createCardEl = overlay;
    overlay.addEventListener('mousedown', e => {
        e.stopPropagation();
        if(e.target === overlay) closeCreateCard();
    });
    const form = overlay.querySelector('.ws-create-card');
    const input = overlay.querySelector('.ws-create-input');
    input.focus();
    form.addEventListener('submit', e => {
        e.preventDefault();
        createCanvasOnBoard(input.value.trim(), overlay);
    });
    overlay.querySelector('.ws-create-cancel').onclick = () => closeCreateCard();
    refreshIcons();
}

async function createCanvasOnBoard(title, overlay=createCardEl){
    if(!overlay || overlay.dataset.busy === '1') return;
    const base = L('智能画布','Smart canvas');
    const name = title || `${base} ${new Date().toLocaleTimeString(langIsEn() ? 'en-US' : 'zh-CN', { hour: '2-digit', minute: '2-digit' })}`;
    const confirmBtn = overlay.querySelector('.ws-create-confirm');
    const cancelBtn = overlay.querySelector('.ws-create-cancel');
    const errorEl = overlay.querySelector('.ws-create-error');
    overlay.dataset.busy = '1';
    confirmBtn.disabled = true;
    cancelBtn.disabled = true;
    errorEl.textContent = '';
    try {
        const res = await fetch('/api/canvases', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                title: name,
                icon: 'sparkles',
                kind: 'smart',
                project: currentProjectId
            })
        });
        const data = await res.json().catch(() => ({}));
        if(!res.ok) throw new Error(data.detail || L('创建失败','Create failed'));
        const nc = data.canvas;
        if(!nc?.id) throw new Error(L('创建失败','Create failed'));
        if(nc.project == null) nc.project = currentProjectId;
        canvases.push(nc);
        adjustCanvasCounts(currentProjectId, 1, 1);   // the creator owns it
        canvasPageTotal += 1;
        canvasPageOffset += 1;
        closeCreateCard(true);
        renderBoard();
        renderProjects();
        openCanvas(nc);
    } catch(e){
        console.error(e);
        overlay.dataset.busy = '0';
        confirmBtn.disabled = false;
        cancelBtn.disabled = false;
        errorEl.textContent = e.message || L('创建失败','Create failed');
        input?.focus();
    }
}

/* ===== Card context menu (rename / delete / move) ===== */
function closeCardMenu(){
    document.querySelector('.ws-card-pop')?.remove();
    document.querySelectorAll('.ws-card-menu[aria-expanded="true"]').forEach(button => button.setAttribute('aria-expanded', 'false'));
}
function openCardMenu(canvasId, anchorBtn){
    closeCardMenu();
    const c = canvases.find(x => x.id === canvasId);
    if(!c) return;
    const role = c.sharing?.role || 'viewer';
    const canEdit = role === 'editor' || role === 'owner';
    const unclaimed = c.sharing?.ownership_state === 'unclaimed';
    const pop = document.createElement('div');
    pop.className = 'ws-card-pop';
    pop.setAttribute('role', 'menu');
    pop.setAttribute('aria-label', L('画布操作','Canvas actions'));
    pop.innerHTML = `
        ${unclaimed ? `<button class="ws-pop-item" role="menuitem" data-act="claim"><i data-lucide="hand"></i><span>${L('认领画布','Claim canvas')}</span></button>` : ''}
        <button class="ws-pop-item" role="menuitem" data-act="copy"><i data-lucide="copy"></i><span>${L('创建我的副本','Create my copy')}</span></button>
        ${canEdit ? '' : '<div class="ws-pop-sep"></div>'}
        <button class="ws-pop-item" role="menuitem" data-act="pin"><i data-lucide="${c.pinned ? 'pin-off' : 'pin'}" class="w-4 h-4"></i><span>${c.pinned ? L('取消置顶','Unpin') : L('置顶','Pin')}</span></button>
        <button class="ws-pop-item" role="menuitem" data-act="rename"><i data-lucide="pencil" class="w-4 h-4"></i><span>${L('重命名','Rename')}</span></button>
        <button class="ws-pop-item" role="menuitem" data-act="export"><i data-lucide="download" class="w-4 h-4"></i><span>${L('导出画布','Export canvas')}</span></button>
        <button class="ws-pop-item" role="menuitem" data-act="export-assets"><i data-lucide="archive" class="w-4 h-4"></i><span>${L('导出画布 + 资源','Export with assets')}</span></button>
        <button class="ws-pop-item" role="menuitem" data-act="cut"><i data-lucide="scissors" class="w-4 h-4"></i><span>${L('剪切到其他项目','Cut to project')}</span></button>
        <div class="ws-pop-sep"></div>
        <button class="ws-pop-item danger" role="menuitem" data-act="delete"><i data-lucide="trash-2" class="w-4 h-4"></i><span>${L('删除','Delete')}</span></button>`;
    document.body.appendChild(pop);
    anchorBtn.setAttribute('aria-expanded', 'true');
    const r = anchorBtn.getBoundingClientRect();
    const w = pop.offsetWidth || 188, h = pop.offsetHeight || 120;
    let left = Math.min(r.left, window.innerWidth - w - 12);
    let top = r.bottom + 6;
    if(top + h > window.innerHeight - 12) top = r.top - h - 6;
    pop.style.left = Math.round(Math.max(12, left)) + 'px';
    pop.style.top = Math.round(Math.max(12, top)) + 'px';
    pop.querySelector('[data-act="claim"]')?.addEventListener('click', () => { closeCardMenu(); claimCanvas(canvasId); });
    pop.querySelector('[data-act="copy"]')?.addEventListener('click', () => { closeCardMenu(); copyCanvas(canvasId); });
    pop.querySelector('[data-act="pin"]').onclick = () => { if(!canEdit) return copyCanvas(canvasId); closeCardMenu(); setCanvasPinned(canvasId, !c.pinned); };
    pop.querySelector('[data-act="rename"]').onclick = () => { if(!canEdit) return copyCanvas(canvasId); closeCardMenu(); startCardRename(canvasId); };
    pop.querySelector('[data-act="export"]').onclick = () => { closeCardMenu(); exportCanvas(canvasId); };
    pop.querySelector('[data-act="export-assets"]').onclick = () => { closeCardMenu(); exportCanvasWithResources(canvasId); };
    pop.querySelector('[data-act="cut"]').onclick = () => { if(!canEdit) return copyCanvas(canvasId); closeCardMenu(); cutCanvas(canvasId); };
    pop.querySelector('[data-act="delete"]').onclick = () => { if(!canEdit) return copyCanvas(canvasId); closeCardMenu(); showCardDeleteConfirm(canvasId); };
    refreshIcons();
}

async function setCanvasPinned(id, pinned){
    const c = canvases.find(x => x.id === id);
    if(c) c.pinned = Boolean(pinned);
    renderBoard();
    await persistMeta(id, { pinned: Boolean(pinned) });
}

function showCardDeleteConfirm(canvasId){
    const card = boardWorld.querySelector(`.ws-card[data-canvas-id="${CSS.escape(canvasId)}"]`);
    if(!card) return;
    boardWorld.querySelectorAll('.ws-card.confirming-delete').forEach(el => {
        if(el !== card) el.classList.remove('confirming-delete');
    });
    card.classList.add('confirming-delete');
}

async function claimCanvas(id){
    try {
        const res = await fetch(`/api/canvases/${encodeURIComponent(id)}/claim`, {method:'POST'});
        const data = await res.json().catch(() => ({}));
        if(!res.ok) throw new Error(data.detail || L('认领失败','Claim failed'));
        await loadAll(); setStatus(L('已认领画布','Canvas claimed'));
    } catch(e){ setStatus(e.message || L('认领失败','Claim failed')); }
}
async function copyCanvas(id){
    try {
        const res = await fetch(`/api/canvases/${encodeURIComponent(id)}/copy`, {method:'POST'});
        const data = await res.json().catch(() => ({}));
        if(!res.ok) throw new Error(data.detail || L('复制失败','Copy failed'));
        if(data.canvas){
            canvases.push({...data.canvas, sharing:data.sharing});
            adjustCanvasCounts(currentProjectId, 1, 1);
            canvasPageTotal += 1;
            canvasPageOffset += 1;
            renderBoard(); renderProjects(); openCanvas(data.canvas);
        }
    } catch(e){ setStatus(e.message || L('复制失败','Copy failed')); }
}

/* ===== Export canvas (download the full canvas JSON) ===== */
async function exportCanvas(id){
    const c = canvases.find(x => x.id === id);
    setStatus(L('正在导出...','Exporting...'));
    try {
        const res = await fetch(`/api/canvases/${encodeURIComponent(id)}`);
        if(!res.ok) throw new Error('export failed');
        const data = await res.json();
        const cv = data.canvas || data;
        const base = String((c?.title) || cv.title || 'canvas').replace(/[\\/:*?"<>|]+/g, '_').trim().slice(0, 60) || 'canvas';
        const blob = new Blob([JSON.stringify(cv, null, 2)], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url; a.download = base + '.json';
        document.body.appendChild(a); a.click(); a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1500);
        setStatus(L('已导出','Exported'));
    } catch(e){ console.error(e); setStatus(L('导出失败','Export failed')); }
}

/* ===== Export canvas with referenced resources ===== */
const ZIP_ENCODER = new TextEncoder();
let ZIP_CRC_TABLE = null;

function safeExportBase(name, fallback = 'canvas'){
    return String(name || fallback).replace(/[\\/:*?"<>|]+/g, '_').trim().slice(0, 60) || fallback;
}

function collectCanvasResourceUrls(value, out = [], seen = new Set()){
    if(value == null) return out;
    if(typeof value === 'string'){
        const text = value.trim();
        if(isCanvasResourceUrl(text) && !seen.has(text)){
            seen.add(text);
            out.push(text);
        }
        return out;
    }
    if(Array.isArray(value)){
        value.forEach(item => collectCanvasResourceUrls(item, out, seen));
        return out;
    }
    if(typeof value === 'object'){
        Object.values(value).forEach(item => collectCanvasResourceUrls(item, out, seen));
    }
    return out;
}

function isCanvasResourceUrl(url){
    return url.startsWith('/assets/') || url.startsWith('/output/') || /^https?:\/\//i.test(url);
}

function exportResourceName(url, index, used){
    let name = '';
    try {
        const parsed = new URL(url, location.origin);
        name = decodeURIComponent(parsed.pathname.split('/').filter(Boolean).pop() || '');
    } catch(e) {
        name = String(url || '').split(/[?#]/)[0].split('/').pop() || '';
    }
    name = safeExportBase(name || `resource-${String(index + 1).padStart(3, '0')}`, `resource-${index + 1}`);
    if(!/\.[a-z0-9]{1,8}$/i.test(name)) name += '.bin';
    let finalName = `resources/${name}`;
    const dot = finalName.lastIndexOf('.');
    const stem = dot > 0 ? finalName.slice(0, dot) : finalName;
    const ext = dot > 0 ? finalName.slice(dot) : '';
    let suffix = 2;
    while(used.has(finalName)){
        finalName = `${stem}-${suffix}${ext}`;
        suffix++;
    }
    used.add(finalName);
    return finalName;
}

async function fetchResourceBytes(url){
    const res = await fetch(url);
    if(!res.ok) throw new Error(`HTTP ${res.status}`);
    return new Uint8Array(await res.arrayBuffer());
}

function zipCrc32(bytes){
    if(!ZIP_CRC_TABLE){
        ZIP_CRC_TABLE = new Uint32Array(256);
        for(let i = 0; i < 256; i++){
            let c = i;
            for(let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
            ZIP_CRC_TABLE[i] = c >>> 0;
        }
    }
    let crc = 0xffffffff;
    for(let i = 0; i < bytes.length; i++) crc = ZIP_CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
    return (crc ^ 0xffffffff) >>> 0;
}

function zipDosTime(date = new Date()){
    const time = (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2);
    const year = Math.max(1980, date.getFullYear());
    const day = ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
    return { time, day };
}

function zipHeader(signature, size){
    const bytes = new Uint8Array(size);
    const view = new DataView(bytes.buffer);
    view.setUint32(0, signature, true);
    return { bytes, view };
}

function createZipBlob(entries){
    const now = zipDosTime();
    const files = [];
    const central = [];
    let offset = 0;
    entries.forEach(entry => {
        const nameBytes = ZIP_ENCODER.encode(entry.name);
        const data = entry.bytes instanceof Uint8Array ? entry.bytes : ZIP_ENCODER.encode(String(entry.bytes || ''));
        const crc = zipCrc32(data);
        const local = zipHeader(0x04034b50, 30 + nameBytes.length);
        local.view.setUint16(4, 20, true);
        local.view.setUint16(6, 0x0800, true);
        local.view.setUint16(8, 0, true);
        local.view.setUint16(10, now.time, true);
        local.view.setUint16(12, now.day, true);
        local.view.setUint32(14, crc, true);
        local.view.setUint32(18, data.length, true);
        local.view.setUint32(22, data.length, true);
        local.view.setUint16(26, nameBytes.length, true);
        local.bytes.set(nameBytes, 30);
        files.push(local.bytes, data);

        const cd = zipHeader(0x02014b50, 46 + nameBytes.length);
        cd.view.setUint16(4, 20, true);
        cd.view.setUint16(6, 20, true);
        cd.view.setUint16(8, 0x0800, true);
        cd.view.setUint16(10, 0, true);
        cd.view.setUint16(12, now.time, true);
        cd.view.setUint16(14, now.day, true);
        cd.view.setUint32(16, crc, true);
        cd.view.setUint32(20, data.length, true);
        cd.view.setUint32(24, data.length, true);
        cd.view.setUint16(28, nameBytes.length, true);
        cd.view.setUint32(42, offset, true);
        cd.bytes.set(nameBytes, 46);
        central.push(cd.bytes);
        offset += local.bytes.length + data.length;
    });
    const centralSize = central.reduce((sum, bytes) => sum + bytes.length, 0);
    const end = zipHeader(0x06054b50, 22);
    end.view.setUint16(8, entries.length, true);
    end.view.setUint16(10, entries.length, true);
    end.view.setUint32(12, centralSize, true);
    end.view.setUint32(16, offset, true);
    return new Blob([...files, ...central, end.bytes], { type:'application/zip' });
}

async function exportCanvasWithResources(id){
    const c = canvases.find(x => x.id === id);
    setStatus(L('正在收集资源...','Collecting assets...'));
    try {
        const res = await fetch(`/api/canvases/${encodeURIComponent(id)}`);
        if(!res.ok) throw new Error('export failed');
        const data = await res.json();
        const cv = data.canvas || data;
        const base = safeExportBase((c?.title) || cv.title || 'canvas');
        const urls = collectCanvasResourceUrls(cv).slice(0, 1000);
        const usedNames = new Set(['canvas.json', 'resources-manifest.json']);
        const entries = [{ name:'canvas.json', bytes:ZIP_ENCODER.encode(JSON.stringify(cv, null, 2)) }];
        const manifest = [];
        let skipped = 0;
        for(let i = 0; i < urls.length; i++){
            const url = urls[i];
            try {
                const bytes = await fetchResourceBytes(url);
                const name = exportResourceName(url, i, usedNames);
                entries.push({ name, bytes });
                manifest.push({ url, file:name, size:bytes.length });
            } catch(e) {
                skipped++;
                manifest.push({ url, skipped:true, reason:String(e?.message || e || 'fetch failed').slice(0, 120) });
            }
        }
        entries.push({ name:'resources-manifest.json', bytes:ZIP_ENCODER.encode(JSON.stringify({ canvas_id:id, resources:manifest }, null, 2)) });
        const blob = createZipBlob(entries);
        const href = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = href;
        a.download = `${base}.zip`;
        document.body.appendChild(a); a.click(); a.remove();
        setTimeout(() => URL.revokeObjectURL(href), 1500);
        const included = Math.max(0, entries.length - 2);
        setStatus(skipped
            ? L(`已导出，跳过 ${skipped} 个资源`, `Exported, skipped ${skipped} assets`)
            : L(`已导出 ${included} 个资源`, `Exported ${included} assets`));
    } catch(e){ console.error(e); setStatus(L('导出失败','Export failed')); }
}

/* ===== Import canvas (workspace level: creates a new canvas) ===== */
// 导出有两档：JSON 是整张画布快照，ZIP 是“画布 + 资源”导出包。导入只新建画布，
// 绝不覆盖已有画布——落点永远是当前项目。ZIP 里的资源由服务端真正搬进本站，
// 所以来自另一台服务器的包也能还原出可用的画面。
let pendingImportFile = null;
let importBusy = false;
let importUpload = null;   // 进行中的 XMLHttpRequest，取消时 abort

function formatBytes(n){
    const bytes = Number(n) || 0;
    if(bytes >= 1024 * 1024 * 1024) return `${(bytes / 1073741824).toFixed(1)} GB`;
    if(bytes >= 1024 * 1024) return `${(bytes / 1048576).toFixed(1)} MB`;
    if(bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
    return `${bytes} B`;
}

function openImportCanvasDialog(file){
    if(!importCanvasModal || !file) return;
    if(!/\.(json|zip)$/i.test(file.name || '')){
        setStatus(L('请选择画布 JSON 或画布导出包（.zip）','Choose a canvas .json or an exported .zip'));
        return;
    }
    pendingImportFile = file;
    const isZip = /\.zip$/i.test(file.name || '');
    const projectName = currentProject()?.name || L('默认项目','Default');
    importCanvasTitle.textContent = L('导入画布','Import canvas');
    importCanvasSubtitle.textContent = `${file.name} · ${formatBytes(file.size)}`;
    importCanvasBody.textContent = isZip
        ? L(`将新建一张画布，放进“${projectName}”。包内资源会完整搬到本服务器并改写为本站地址，因此来自其他服务器的导出包也能直接用。`, `A new canvas will be created in “${projectName}”. Assets inside the package are copied onto this server and re-pointed to local URLs, so packages from another server work too.`)
        : L(`将从此文件新建一张画布，并放进“${projectName}”。该文件不含资源，画面引用的素材必须在本服务器上已存在。`, `A new canvas will be created in “${projectName}”. This file carries no assets, so referenced media must already exist on this server.`);
    if(importCanvasTitleLabel) importCanvasTitleLabel.textContent = L('画布名称','Canvas name');
    if(importCanvasTitleInput) importCanvasTitleInput.value = String(file.name || '').replace(/\.(json|zip)$/i, '').slice(0, 80);
    if(importCanvasError){ importCanvasError.textContent = ''; importCanvasError.classList.remove('show'); }
    if(importCanvasCancelBtn) importCanvasCancelBtn.textContent = L('取消','Cancel');
    paintImportConfirm();
    importCanvasModal.classList.add('active');
    importCanvasModal.setAttribute('aria-hidden', 'false');
    refreshIcons();
    (importCanvasTitleInput || importCanvasConfirmBtn)?.focus();
}

function paintImportConfirm(ratio = 0, phase = 'upload'){
    if(!importCanvasConfirmBtn) return;
    importCanvasConfirmBtn.disabled = importBusy;
    if(!importBusy){
        importCanvasConfirmBtn.textContent = L('导入为新画布','Import as new canvas');
        return;
    }
    if(phase === 'server'){
        importCanvasConfirmBtn.textContent = L('正在导入…（服务端正在搬运资源，请勿关闭页面）','Importing… (copying assets on the server)');
        return;
    }
    importCanvasConfirmBtn.textContent = ratio > 0
        ? L(`正在上传… ${Math.round(ratio * 100)}%`, `Uploading… ${Math.round(ratio * 100)}%`)
        : L('正在导入…','Importing…');
}

// 导入响应里的画布已在服务端落盘，前端只补看板要用的展示字段。
function paintImportedCanvas(canvas, projectId){
    canvas.id = String(canvas.id || '');
    canvas.title = String(canvas.title || '').trim() || L('智能画布','Smart canvas');
    canvas.project = canvas.project || projectId;
    canvas.cover_url = canvas.cover_url || '';
    canvas.node_count = Number(canvas.node_count || 0);
}

function closeImportCanvasDialog(force=false){
    if(importBusy && !force) return;
    pendingImportFile = null;
    importCanvasModal?.classList.remove('active');
    importCanvasModal?.setAttribute('aria-hidden', 'true');
    if(importCanvasInput) importCanvasInput.value = '';   // allow re-picking the same file
}

// 上传/解析/搬资源都在同一次请求里，POST 的进度就代表整体进度；不用 fetch 是因为
// 它拿不到上传百分比，导入几十 MB 的包时界面会看起来像卡死。
function postImportCanvas(form, onProgress){
    return new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        importUpload = xhr;
        xhr.open('POST', '/api/canvases/import');
        xhr.responseType = 'text';
        // upload.onprogress 到 100% 只表示字节发完了，服务端还要解包、搬几百个资源，
        // 所以发完之后切到 onPhase('server')，由 paintImportConfirm 换成「服务端正在搬运」。
        xhr.upload.onprogress = e => {
            if(!e.lengthComputable) return;
            const done = e.loaded >= e.total;
            onProgress(done ? 1 : e.loaded / e.total, done ? 'server' : 'upload');
        };
        xhr.onload = () => {
            let payload = {};
            try { payload = JSON.parse(xhr.responseText || '{}'); } catch(e) { payload = {}; }
            resolve({ ok: xhr.status >= 200 && xhr.status < 300, status: xhr.status, data: payload });
        };
        xhr.onerror = () => reject(new Error(L('网络中断，导入未完成','Network error — import did not finish')));
        xhr.onabort = () => reject(new Error(L('已取消导入','Import cancelled')));
        xhr.send(form);
    }).finally(() => { importUpload = null; });
}

function reportImportResult(data, targetName){
    const missing = Number(data.resource_missing || 0);
    const moved = Number(data.resources_imported || 0);
    const reused = Number(data.resources_reused || 0);
    const parts = [];
    if(moved > 0) parts.push(L(`资源 ${moved} 个已搬到本站${reused > 0 ? `（另有 ${reused} 处重复引用已一并指向它们）` : ''}`, `${moved} asset(s) copied here${reused > 0 ? ` (${reused} duplicate reference(s) re-pointed)` : ''}`));
    if(missing > 0) parts.push(L(`${missing} 个素材缺失`, `${missing} asset(s) missing`));
    setStatus(parts.length
        ? L(`已导入到「${targetName}」，${parts.join('，')}`, `Imported to ${targetName} — ${parts.join(', ')}`)
        : L(`已导入到「${targetName}」`, `Imported to ${targetName}`));
}

async function submitImportCanvas(){
    const file = pendingImportFile;
    if(!file || importBusy) return;
    const projectId = currentProjectId || 'default';
    importBusy = true;
    paintImportConfirm();
    if(importCanvasError){ importCanvasError.textContent = ''; importCanvasError.classList.remove('show'); }
    try {
        const form = new FormData();
        form.append('file', file, file.name || 'canvas.json');
        form.append('title', String(importCanvasTitleInput?.value || '').trim());
        form.append('project', projectId);
        const res = await postImportCanvas(form, (ratio, phase) => paintImportConfirm(ratio, phase));
        if(!res.ok){
            const detail = res.data?.detail;
            throw new Error(typeof detail === 'string' ? detail : L('导入失败','Import failed'));
        }
        const nc = res.data?.canvas || {};
        paintImportedCanvas(nc, projectId);
        if(!nc.id) throw new Error(L('导入失败：未返回画布','Import failed: no canvas returned'));
        pendingImportFile = null;
        importBusy = false;
        closeImportCanvasDialog(true);
        // 导入落在当前项目：把卡片插进已加载的这一页，计数与看板同步递增。
        canvases.push({ ...nc, sharing: res.data.sharing });
        adjustCanvasCounts(projectId, 1, 1);
        canvasPageTotal += 1;
        canvasPageOffset += 1;
        renderBoard();
        renderProjects();
        reportImportResult(res.data, res.data.project_name || L('当前项目','current project'));
        openCanvas(nc);
        return;
    } catch(e){
        console.error(e);
        if(importCanvasError){
            importCanvasError.textContent = e.message || L('导入失败','Import failed');
            importCanvasError.classList.add('show');
        }
        setStatus(e.message || L('导入失败','Import failed'));
    } finally {
        importBusy = false;
        paintImportConfirm();
    }
}

function handleImportCanvasFile(event){
    const file = event.target?.files?.[0];
    if(!file) return;
    // Reset the input so picking the same file again still fires a change event.
    if(event.target) event.target.value = '';
    openImportCanvasDialog(file);
}

/* ===== Cut / paste a canvas across projects ===== */
function cutCanvas(id){
    const c = canvases.find(x => x.id === id);
    if(!c) return;
    clipboardCanvasId = id;
    // Keep a snapshot: the board only holds the current project's page, so after
    // switching projects the cut canvas is no longer in `canvases`.
    clipboardCanvas = { ...c };
    setStatus(L('已剪切，切换到目标项目后点“粘贴到此项目”','Cut — open another project, then Paste'));
    renderBoard();
}
function updatePasteBtn(){
    if(!pasteCanvasBtn) return;
    const inCurrent = !!clipboardCanvas && (clipboardCanvas.project || 'default') === currentProjectId;
    const show = !!clipboardCanvasId && !!clipboardCanvas && !inCurrent;
    pasteCanvasBtn.style.display = show ? 'inline-flex' : 'none';
}
async function pasteCanvas(){
    if(!clipboardCanvasId || !clipboardCanvas) { updatePasteBtn(); return; }
    const c = clipboardCanvas;
    const targetPid = currentProjectId;
    clipboardCanvasId = null;
    clipboardCanvas = null;
    if((c.project || 'default') === targetPid){ updatePasteBtn(); renderBoard(); setStatus(L('已在当前项目','Already in this project')); return; }
    await moveCanvasToProject(c.id, targetPid, c);
}

function startCardRename(canvasId){
    const card = boardWorld.querySelector(`.ws-card[data-canvas-id="${CSS.escape(canvasId)}"]`);
    const c = canvases.find(x => x.id === canvasId);
    if(!card || !c) return;
    const titleEl = card.querySelector('.ws-card-title');
    if(!titleEl || titleEl.querySelector('input')) return;
    const input = document.createElement('input');
    input.type = 'text'; input.maxLength = 80; input.value = c.title || '';
    input.className = 'ws-card-title-input';
    titleEl.innerHTML = ''; titleEl.appendChild(input);
    input.onmousedown = e => e.stopPropagation();
    input.onclick = e => e.stopPropagation();
    input.focus(); input.select();
    let done = false;
    const finish = commit => {
        if(done) return; done = true;
        const v = input.value.trim();
        if(commit && v && v !== c.title) setCanvasTitle(canvasId, v);
        else renderBoard();
    };
    input.onblur = () => finish(true);
    input.onkeydown = e => {
        e.stopPropagation();
        if(e.key === 'Enter'){ e.preventDefault(); finish(true); }
        if(e.key === 'Escape'){ e.preventDefault(); finish(false); }
    };
}

async function setCanvasTitle(id, title){
    const c = canvases.find(x => x.id === id);
    if(c) c.title = title;
    renderBoard();
    await persistMeta(id, { title });
}

async function moveCanvasToProject(id, projectId, known){
    const c = canvases.find(x => x.id === id) || known || null;
    const fromPid = c ? (c.project || 'default') : '';
    const editable = ['owner', 'editor'].includes(c?.sharing?.role);
    if(c) c.project = projectId;
    if(fromPid && fromPid !== projectId){
        // Keep the sidebar badges and delete-project dialog exact without a reload.
        adjustCanvasCounts(fromPid, -1, editable ? -1 : 0);
        adjustCanvasCounts(projectId, 1, editable ? 1 : 0);
    }
    if(projectId === currentProjectId){
        // Paste target: refetch the first page so the moved card and header agree.
        await persistMeta(id, { project: projectId });
        await loadBoardPage({ reset: true });
        setStatus(L('已移动','Moved'));
        return;
    }
    const wasHere = fromPid === currentProjectId;
    canvases = canvases.filter(x => x.id !== id);
    if(wasHere){
        canvasPageTotal = Math.max(0, canvasPageTotal - 1);
        canvasPageOffset = Math.max(0, canvasPageOffset - 1);
    }
    renderBoard();
    renderProjects();
    setStatus(L('已移动','Moved'));
    await persistMeta(id, { project: projectId });
}

/* ===== Card meta persist (POST /meta) ===== */
async function persistMeta(id, patch){
    try {
        const res = await fetch(`/api/canvases/${encodeURIComponent(id)}/meta`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(patch)
        });
        if(!res.ok) throw new Error('meta save failed');
        const data = await res.json();
        if(data.canvas){
            const idx = canvases.findIndex(x => x.id === id);
            if(idx >= 0) canvases[idx] = { ...canvases[idx], ...data.canvas };
        }
    } catch(e){ console.error(e); setStatus(L('保存失败','Save failed')); }
}

/* ===== Delete canvas (soft -> trash, with confirm) ===== */
async function deleteCanvas(id){
    const c = canvases.find(x => x.id === id);
    if(!c) return;
    try {
        const res = await fetch(`/api/canvases/${encodeURIComponent(id)}`, { method: 'DELETE' });
        if(!res.ok) throw new Error('delete failed');
        canvases = canvases.filter(x => x.id !== id);
        const editable = ['owner', 'editor'].includes(c.sharing?.role);
        adjustCanvasCounts(c.project || 'default', -1, editable ? -1 : 0);
        canvasPageTotal = Math.max(0, canvasPageTotal - 1);
        canvasPageOffset = Math.max(0, canvasPageOffset - 1);
        renderBoard();
        renderProjects();
        refreshTrashCount();
        setStatus(L('已移入回收站','Moved to trash'));
    } catch(e){ console.error(e); setStatus(L('删除失败','Delete failed')); }
}

/* ===== Trash / recycle bin ===== */
async function refreshTrashCount(){
    try {
        const res = await fetch('/api/canvases/trash');
        if(!res.ok) return;
        const data = await res.json();
        deletedCanvases = data.canvases || [];
        const n = deletedCanvases.length;
        trashBadge.textContent = String(n);
        trashBadge.classList.toggle('visible', n > 0);
    } catch(e){}
}
async function openTrashView(){
    trashEntryBtn.classList.add('active');
    trashPanel.classList.add('active');
    closeCardMenu(); closeCreateCard();
    await loadTrash();
}
function closeTrashView(){
    trashEntryBtn.classList.remove('active');
    trashPanel.classList.remove('active');
}
async function loadTrash(){
    try {
        const res = await fetch('/api/canvases/trash');
        if(!res.ok) throw new Error('trash load failed');
        const data = await res.json();
        deletedCanvases = data.canvases || [];
        renderTrash();
        const n = deletedCanvases.length;
        trashBadge.textContent = String(n);
        trashBadge.classList.toggle('visible', n > 0);
    } catch(e){ console.error(e); setStatus(L('加载回收站失败','Load trash failed')); }
}
function renderTrash(){
    trashListEl.innerHTML = '';
    if(!deletedCanvases.length){
        const empty = document.createElement('div');
        empty.className = 'ws-trash-empty';
        empty.textContent = L('回收站为空','Trash is empty');
        trashListEl.appendChild(empty);
        return;
    }
    deletedCanvases.forEach(c => {
        const projName = (projects.find(p => p.id === (c.project || 'default')) || {}).name || L('默认项目','Default');
        const card = document.createElement('div');
        card.className = 'ws-trash-card';
        card.dataset.canvasId = c.id;
        card.innerHTML = `
            <div class="ws-card-top">
                <span class="ws-card-icon">${renderCanvasIcon(/[^\x00-\x7F]/.test(c.icon || '') ? 'sparkles' : c.icon, 17)}</span>
                <span class="ws-card-kind smart">${L('智能','Smart')}</span>
            </div>
            <div class="ws-card-title">${escapeHtml(c.title)}</div>
            <div class="ws-card-meta"><span class="ws-card-nodes">${escapeHtml(projName)}</span><span class="ws-card-meta-dot"></span><span class="ws-card-time">${formatCanvasTime(c.deleted_at)}</span></div>
            <div class="ws-card-actions">
                <button class="ws-trash-act restore" type="button"><i data-lucide="rotate-ccw" class="w-3.5 h-3.5"></i><span>${L('恢复','Restore')}</span></button>
                <button class="ws-trash-act purge" type="button"><i data-lucide="trash-2" class="w-3.5 h-3.5"></i><span>${L('彻底删除','Delete')}</span></button>
            </div>
            <div class="ws-trash-confirm">
                <div class="ws-trash-confirm-title">${L('彻底删除？不可恢复','Delete permanently?')}</div>
                <div class="ws-trash-confirm-actions">
                    <button class="ws-trash-confirm-yes" type="button">${L('删除','Delete')}</button>
                    <button class="ws-trash-confirm-no" type="button">${L('取消','Cancel')}</button>
                </div>
            </div>`;
        card.querySelector('.ws-trash-act.restore').onclick = () => restoreCanvas(c.id);
        card.querySelector('.ws-trash-act.purge').onclick = () => card.classList.add('confirming');
        card.querySelector('.ws-trash-confirm-yes').onclick = () => purgeCanvas(c.id);
        card.querySelector('.ws-trash-confirm-no').onclick = () => card.classList.remove('confirming');
        trashListEl.appendChild(card);
    });
    refreshIcons();
}
async function restoreCanvas(id){
    try {
        const res = await fetch(`/api/canvases/${encodeURIComponent(id)}/restore`, { method: 'POST' });
        if(!res.ok) throw new Error('restore failed');
        deletedCanvases = deletedCanvases.filter(c => c.id !== id);
        await loadAll();           // restored canvas returns to its stored project
        renderTrash();
        setStatus(L('已恢复','Restored'));
    } catch(e){ console.error(e); setStatus(L('恢复失败','Restore failed')); }
}
async function purgeCanvas(id){
    try {
        const res = await fetch(`/api/canvases/${encodeURIComponent(id)}/purge`, { method: 'DELETE' });
        if(!res.ok) throw new Error('purge failed');
        deletedCanvases = deletedCanvases.filter(c => c.id !== id);
        renderTrash();
        const n = deletedCanvases.length;
        trashBadge.textContent = String(n);
        trashBadge.classList.toggle('visible', n > 0);
        setStatus(L('已彻底删除','Deleted'));
    } catch(e){ console.error(e); setStatus(L('删除失败','Delete failed')); }
}

/* ===== Event bindings ===== */
boardRefreshBtn.addEventListener('click', loadAll);
pasteCanvasBtn?.addEventListener('click', pasteCanvas);
canvasSearchToggle?.addEventListener('click', () => {
    canvasSearchWrap.classList.toggle('expanded');
    if(canvasSearchWrap.classList.contains('expanded')) canvasSearchInput?.focus();
    else {
        canvasSearchQuery = '';
        if(canvasSearchInput) canvasSearchInput.value = '';
        loadBoardPage({ reset: true });
    }
});
canvasSearchInput?.addEventListener('input', () => {
    canvasSearchQuery = canvasSearchInput.value || '';
    renderBoard();                                   // narrow the loaded page at once
    clearTimeout(searchDebounceTimer);
    searchDebounceTimer = setTimeout(() => loadBoardPage({ reset: true }), 250);
});
studioSettingsBtn?.addEventListener('click', () => {
    window.parent.postMessage({ type:'studio:toggle-settings' }, '*');
});
mobileProjectToggle?.addEventListener('click', () => workspace.classList.add('sidebar-open'));
mobileSidebarClose?.addEventListener('click', () => workspace.classList.remove('sidebar-open'));
mobileSidebarBackdrop?.addEventListener('click', () => workspace.classList.remove('sidebar-open'));

newProjectBtn.addEventListener('click', openNewProject);
newProjectConfirm.addEventListener('click', createProject);
newProjectCancel.addEventListener('click', closeNewProject);
newProjectInput.addEventListener('keydown', e => {
    if(e.key === 'Enter'){ e.preventDefault(); createProject(); }
    if(e.key === 'Escape'){ e.preventDefault(); closeNewProject(); }
});

projectDeleteWithCanvasesBtn.addEventListener('click', () => confirmDeleteProject(true));
projectDeleteKeepBtn.addEventListener('click', () => confirmDeleteProject(false));
projectDeleteCancelBtn.addEventListener('click', closeProjectDeleteDialog);
projectDeleteModal.addEventListener('click', e => { if(e.target === projectDeleteModal) closeProjectDeleteDialog(); });

importCanvasBtn?.addEventListener('click', () => { closeCardMenu(); importCanvasInput?.click(); });
importCanvasInput?.addEventListener('change', handleImportCanvasFile);
importCanvasConfirmBtn?.addEventListener('click', submitImportCanvas);
importCanvasCancelBtn?.addEventListener('click', () => closeImportCanvasDialog());
importCanvasTitleInput?.addEventListener('keydown', e => {
    if(e.key === 'Enter'){ e.preventDefault(); submitImportCanvas(); }
});
importCanvasModal?.addEventListener('click', e => { if(e.target === importCanvasModal) closeImportCanvasDialog(); });
// Dropping a canvas file on the board imports it into the current project too.
board.addEventListener('dragover', e => {
    if(!e.dataTransfer || !Array.from(e.dataTransfer.types || []).includes('Files')) return;
    e.preventDefault();
});
board.addEventListener('drop', e => {
    const file = e.dataTransfer?.files?.[0];
    if(!file) return;
    e.preventDefault();
    openImportCanvasDialog(file);
});

trashEntryBtn.addEventListener('click', () => {
    if(trashPanel.classList.contains('active')) closeTrashView();
    else openTrashView();
});
trashCloseBtn.addEventListener('click', closeTrashView);

// close card menu when clicking outside
document.addEventListener('mousedown', e => {
    if(document.querySelector('.ws-card-pop') && !e.target.closest('.ws-card-pop') && !e.target.closest('.ws-card-menu')){
        closeCardMenu();
    }
    if(document.querySelector('.ws-card.confirming-delete') && !e.target.closest('.ws-card.confirming-delete')){
        boardWorld.querySelectorAll('.ws-card.confirming-delete').forEach(el => el.classList.remove('confirming-delete'));
    }
});

document.addEventListener('keydown', e => {
    if(e.key !== 'Escape') return;
    if(projectDeleteModal.classList.contains('active')){ closeProjectDeleteDialog(); return; }
    closeCardMenu();
    closeCreateCard();
    boardWorld.querySelectorAll('.ws-card.confirming-delete').forEach(el => el.classList.remove('confirming-delete'));
    if(trashPanel.classList.contains('active')) closeTrashView();
});

// language switch from parent (index.html) via postMessage
window.addEventListener('message', event => {
    if(event.origin && event.origin !== location.origin) return;
    if(event.data?.type === 'studio-lang'){
        if(event.data.lang && window.StudioI18n) StudioI18n.set(event.data.lang);
        window.StudioI18n?.apply?.();
        renderProjects();
        renderBoard();
        if(trashPanel.classList.contains('active')) renderTrash();
        if(projectDeleteModal.classList.contains('active')) paintProjectDeleteDialog();
        refreshIcons();
    }
});

// Near-bottom scroll pulls the next page; a resize may leave the page short, so
// refill then too. Both paths are no-ops when everything is already loaded.
board.addEventListener('scroll', () => {
    if(!canvasHasMore || canvasPageLoading) return;
    if(board.scrollTop + board.clientHeight < board.scrollHeight - 240) return;
    loadBoardPage({ reset: false });
}, { passive: true });
let resizeFillTimer = null;
window.addEventListener('resize', () => {
    clearTimeout(resizeFillTimer);
    resizeFillTimer = setTimeout(maybeFillBoard, 180);
});

/* ===== Boot ===== */
window.StudioI18n?.apply?.();
loadAll();
refreshIcons();
