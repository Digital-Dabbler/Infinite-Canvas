/*
 * P4-07 正式入口真实浏览器验收（隔离本地服务）：
 * - 加载完整生产 static/smart-canvas.html 与真实 smart-canvas.js；
 * - 所有 /api/* 均由本文件内存替身应答，不访问 RunningHub，不读真实画布/凭据；
 * - Chrome host-resolver 阻断非 127.0.0.1 域名，提交只写入内存请求记录。
 */
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const R = require(path.join(ROOT, 'static', 'js', 'psd-regions.js'));
const OUT_DIR = path.resolve(process.argv[2] || path.join(ROOT, 'rh-output', 'p4-evidence'));
const CHROME = process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png' };
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const results = [];
function check(name, condition, detail) {
  const ok = Boolean(condition);
  results.push({ name, ok, detail: detail === undefined ? '' : String(detail) });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok || detail === undefined ? '' : ' :: ' + detail}`);
  if (!ok) throw new Error(`check failed: ${name}${detail === undefined ? '' : ' :: ' + detail}`);
}
function near(a, b, tolerance = 1) { return Math.abs(Number(a) - Number(b)) <= tolerance; }
function rectNear(a, b, tolerance = 1.2) { return a.every((v, i) => near(v, b[i], tolerance)); }

function sampleSvg() {
  return [
    '<svg xmlns="http://www.w3.org/2000/svg" width="1600" height="1000" viewBox="0 0 1600 1000">',
    '<defs><linearGradient id="bg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#14203f"/><stop offset="1" stop-color="#25164e"/></linearGradient>',
    '<radialGradient id="blue" cx="45%" cy="35%" r="75%"><stop offset="0" stop-color="#8fdcff"/><stop offset="1" stop-color="#3d9be8"/></radialGradient>',
    '<radialGradient id="pink" cx="50%" cy="35%" r="70%"><stop offset="0" stop-color="#ffd6df"/><stop offset="1" stop-color="#ff6a92"/></radialGradient></defs>',
    '<rect width="1600" height="1000" fill="url(#bg)"/>',
    '<rect x="580" y="20" width="440" height="190" rx="4" fill="#0d4548" stroke="#e0be4c" stroke-width="5"/>',
    '<text x="800" y="72" text-anchor="middle" font-family="Arial, sans-serif" font-weight="700" font-size="32" fill="#ffe06a">16,347,963</text>',
    '<text x="800" y="160" text-anchor="middle" font-family="Arial, sans-serif" font-weight="800" font-size="44" fill="#ffffff">JACKPOT</text>',
    '<g><circle cx="310" cy="320" r="96" fill="#f2782e" stroke="#ffe4a2" stroke-width="6"/><polygon points="366,320 445,250 445,390" fill="#f2782e"/><circle cx="265" cy="285" r="15" fill="#ffffff"/></g>',
    '<g><circle cx="1270" cy="320" r="96" fill="#f2782e" stroke="#ffe4a2" stroke-width="6"/><polygon points="1326,320 1405,250 1405,390" fill="#f2782e"/><circle cx="1225" cy="285" r="15" fill="#ffffff"/></g>',
    '<text x="512" y="354" font-family="Arial, sans-serif" font-size="116" font-weight="800" fill="#ffd35c">K</text>',
    '<ellipse cx="320" cy="520" rx="100" ry="80" fill="url(#blue)" stroke="#bfeaff" stroke-width="3"/>',
    '<ellipse cx="1040" cy="520" rx="100" ry="80" fill="url(#blue)" stroke="#bfeaff" stroke-width="3"/>',
    '<circle cx="560" cy="530" r="92" fill="#ff4f87" opacity="0.75"/><ellipse cx="560" cy="498" rx="72" ry="46" fill="url(#pink)" stroke="#ffd5de" stroke-width="3"/><rect x="485" y="535" width="150" height="82" rx="4" fill="#d63369"/>',
    '<rect x="20" y="20" width="1560" height="960" fill="none" stroke="#526889" stroke-width="2" stroke-dasharray="18 12" opacity="0.45"/>',
    '</svg>',
  ].join('');
}
function mockCanvas() {
  const now = Date.now();
  return {
    id: 'canvas-test', title: 'P4-07 浏览器验收（内存画布）', icon: 'layers',
    viewport: { x: 0, y: 0, scale: 1 }, settings: {}, generationSettingsMemory: {},
    nodes: [{
      id: 'src-mock', type: 'smart-image-upload', x: 120, y: 140, title: '合成验收样图', scale: 1,
      images: [{ name: 'source.svg', url: '/mock/source.svg', natural_w: 1600, natural_h: 1000, kind: 'image' }],
      activeImageIndex: 0, created_at: now,
    }],
    connections: [], logs: [], media_catalog: [], created_at: now, updated_at: now,
  };
}
function readBody(req) {
  return new Promise(resolve => {
    let raw = '';
    req.on('data', chunk => { raw += chunk; if (raw.length > 2_000_000) req.destroy(); });
    req.on('end', () => {
      let parsed = null;
      try { parsed = raw ? JSON.parse(raw) : null; } catch (_) { parsed = null; }
      resolve({ raw, parsed });
    });
  });
}

function startMockServer() {
  const mock = {
    requests: [], unknownApis: [], operations: [], psdPosts: [], pollGets: [],
    canvas: mockCanvas(),
  };
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const pathname = decodeURIComponent(url.pathname);
    const send = (status, body, type = 'application/json; charset=utf-8') => {
      res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store' });
      res.end(type === 'application/json; charset=utf-8' ? JSON.stringify(body) : body);
    };
    mock.requests.push({ method: req.method, path: pathname, query: url.search });
    if (pathname === '/mock/source.svg') { res.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'no-store' }); res.end(sampleSvg()); return; }
    if (pathname === '/api/canvases/canvas-test' && req.method === 'GET') { send(200, { canvas: mock.canvas, sharing: { role: 'editor' }, boot_id: 'mock-boot' }); return; }
    if (/^\/api\/canvases\/[^/]+\/operations$/.test(pathname) && req.method === 'POST') {
      const body = await readBody(req);
      mock.operations.push({ path: pathname, body: body.parsed });
      send(200, { ok: true, revision: mock.operations.length });
      return;
    }
    if (pathname === '/api/canvas-psd-tasks' && req.method === 'POST') {
      const body = await readBody(req);
      mock.psdPosts.push(body.parsed);
      send(200, { ok: true, task_id: 'mock-task-1', status: 'queued', usage_event_id: 'mock-event-1', canvas_bound: true });
      return;
    }
    if (pathname.startsWith('/api/canvas-psd-tasks/') && req.method === 'GET') {
      mock.pollGets.push(pathname);
      send(200, { id: 'mock-task-1', type: 'canvas-psd', status: 'running', created_at: Date.now(), updated_at: Date.now(), error: '' });
      return;
    }
    if (pathname === '/api/config') {
      send(200, { ok: true, user_id: 'mock-user', api_profile: { id: 'mock-profile', name: 'Mock' }, api_providers: [], comfy_instances: [] });
      return;
    }
    if (pathname === '/api/auth/me') { send(200, { user: { id: 'mock-user', role: 'user', preferences: { canvas_font_scale: 1 } } }); return; }
    if (pathname === '/api/workflows') { send(200, { workflows: [] }); return; }
    if (pathname === '/api/prompt-libraries') { send(200, { library: { libraries: [] } }); return; }
    if (pathname === '/api/smart-canvas/prompt-templates') { send(200, { templates: [] }); return; }
    if (pathname === '/api/asset-library') { send(200, { items: [], categories: [], updated_at: 0 }); return; }
    if (pathname === '/api/local-assets') { send(200, { items: [], tree: null }); return; }
    if (pathname === '/api/asset-url-library') { send(200, { library: { items: [], updated_at: 0 } }); return; }
    if (pathname === '/api/canvas-agent/session') { send(200, { session: { id: 'mock-session', canvas_id: 'canvas-test', event_cursor: 0 } }); return; }
    if (pathname.startsWith('/api/')) {
      mock.unknownApis.push({ method: req.method, path: pathname });
      if (pathname.includes('/estimate')) { send(404, { detail: 'mock: estimate disabled' }); return; }
      send(200, { ok: true, items: [], workflows: [], templates: [], libraries: [], models: [], api_providers: [] });
      return;
    }
    // 生产静态文件（仅 GET）
    if (req.method !== 'GET' && req.method !== 'HEAD') { send(404, { detail: 'not found' }); return; }
    const target = path.resolve(ROOT, '.' + pathname);
    if (!target.startsWith(ROOT + path.sep) || !fs.existsSync(target) || !fs.statSync(target).isFile()) { send(404, { detail: 'not found' }); return; }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(target).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    if (req.method === 'HEAD') { res.end(); return; }
    fs.createReadStream(target).pipe(res);
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port, mock }));
  });
}

class CDP {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.seq = 0;
    this.pending = new Map();
    this.handlers = new Map();
    this.opened = new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve, { once: true });
      this.ws.addEventListener('error', reject, { once: true });
    });
    this.ws.addEventListener('message', event => {
      const message = JSON.parse(String(event.data));
      if (message.id && this.pending.has(message.id)) {
        const { resolve, reject } = this.pending.get(message.id);
        this.pending.delete(message.id);
        if (message.error) reject(new Error(message.error.message || 'CDP error')); else resolve(message.result || {});
      } else if (message.method) {
        for (const handler of this.handlers.get(message.method) || []) handler(message.params || {});
      }
    });
  }
  on(method, handler) { if (!this.handlers.has(method)) this.handlers.set(method, []); this.handlers.get(method).push(handler); }
  async send(method, params = {}) {
    await this.opened;
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  close() { try { this.ws.close(); } catch (_) {} }
}

async function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  if (!fs.existsSync(CHROME)) throw new Error(`Chrome not found: ${CHROME}`);
  const { server, port, mock } = await startMockServer();
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'p4-prod-chrome-'));
  const chrome = spawn(CHROME, [
    '--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-first-run', '--no-default-browser-check',
    '--disable-extensions', '--disable-background-networking', '--disable-component-update', '--disable-sync', '--mute-audio',
    '--remote-debugging-port=0', '--remote-allow-origins=*', `--user-data-dir=${profile}`,
    '--window-size=1440,900', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', 'about:blank',
  ], { stdio: 'ignore', windowsHide: true });
  const cleanup = () => {
    try { chrome.kill(); } catch (_) {}
    try { server.close(); } catch (_) {}
    setTimeout(() => { try { fs.rmSync(profile, { recursive: true, force: true }); } catch (_) {} }, 300);
  };
  try {
    const portFile = path.join(profile, 'DevToolsActivePort');
    let debugPort = 0;
    for (let i = 0; i < 120; i += 1) {
      if (fs.existsSync(portFile)) {
        const first = fs.readFileSync(portFile, 'utf8').split(/\r?\n/)[0];
        if (/^\d+$/.test(first)) { debugPort = Number(first); break; }
      }
      await sleep(100);
    }
    if (!debugPort) throw new Error('Chrome DevTools port did not open');
    let pageTarget = null;
    for (let i = 0; i < 50; i += 1) {
      const targets = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json();
      pageTarget = targets.find(t => t.type === 'page');
      if (pageTarget) break;
      await sleep(100);
    }
    if (!pageTarget) throw new Error('No Chrome page target');
    const cdp = new CDP(pageTarget.webSocketDebuggerUrl);
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    const pageErrors = [];
    const externalRequests = [];
    cdp.on('Runtime.exceptionThrown', event => {
      pageErrors.push(event.exceptionDetails?.exception?.description || event.exceptionDetails?.text || 'exception');
    });
    await cdp.send('Network.enable');
    cdp.on('Network.requestWillBeSent', event => {
      const raw = event.request?.url || '';
      if (/^https?:\/\//i.test(raw) && !raw.startsWith(`http://127.0.0.1:${port}/`)) externalRequests.push(raw);
    });
    async function evalJs(expression, awaitPromise = false) {
      const result = await cdp.send('Runtime.evaluate', { expression, awaitPromise, returnByValue: true, userGesture: true });
      if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text || 'evaluate failed');
      return result.result?.value;
    }
    async function waitFor(expression, timeoutMs = 12000) {
      const deadline = Date.now() + timeoutMs;
      let last = '';
      while (Date.now() < deadline) {
        try { if (await evalJs(expression)) return true; } catch (error) { last = error.message; }
        await sleep(100);
      }
      throw new Error(`waitFor timeout: ${expression} ${last}`);
    }
    async function screenshot(name) {
      await sleep(180);
      const shot = await cdp.send('Page.captureScreenshot', { format: 'png', fromSurface: true, captureBeyondViewport: false });
      fs.writeFileSync(path.join(OUT_DIR, name), Buffer.from(shot.data, 'base64'));
      console.log(`SHOT ${path.join(OUT_DIR, name)}`);
    }
    async function mouse(type, x, y, extra = {}) { await cdp.send('Input.dispatchMouseEvent', { type, x, y, ...extra }); }
    async function drag(from, to, steps = 8, button = 'left') {
      const buttons = button === 'left' ? 1 : (button === 'middle' ? 4 : 0);
      await mouse('mouseMoved', from.x, from.y, { button: 'none', buttons: 0 });
      await mouse('mousePressed', from.x, from.y, { button, buttons, clickCount: 1 });
      for (let i = 1; i <= steps; i += 1) {
        const t = i / steps;
        await mouse('mouseMoved', from.x + (to.x - from.x) * t, from.y + (to.y - from.y) * t, { button, buttons });
        await sleep(14);
      }
      await mouse('mouseReleased', to.x, to.y, { button, buttons: 0, clickCount: 1 });
      await sleep(90);
    }
    async function clickAt(point) {
      await mouse('mouseMoved', point.x, point.y, { button: 'none', buttons: 0 });
      await mouse('mousePressed', point.x, point.y, { button: 'left', buttons: 1, clickCount: 1 });
      await mouse('mouseReleased', point.x, point.y, { button: 'left', buttons: 0, clickCount: 1 });
      await sleep(100);
    }
    async function elementCenter(selector) {
      const center = await evalJs(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return null; const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height }; })()`);
      if (!center || center.w <= 0 || center.h <= 0) throw new Error(`element not clickable: ${selector}`);
      return { x: center.x, y: center.y };
    }
    async function clickElement(selector) { await clickAt(await elementCenter(selector)); }
    async function waitUntil(predicate, message, timeoutMs = 8000) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (predicate()) return true;
        await sleep(80);
      }
      throw new Error(`waitUntil timeout: ${message || predicate}`);
    }
    async function imageRectInfo() {
      return evalJs(`(() => { const img=document.getElementById('psdCreateImage').getBoundingClientRect(); const st=psdRegionController.getState(); return {left:img.left,top:img.top,width:img.width,height:img.height,W:st.imageWidth,H:st.imageHeight}; })()`);
    }
    function srcPoint(info, x, y) {
      return { x: info.left + (x / info.W) * info.width, y: info.top + (y / info.H) * info.height };
    }
    async function overlayAlignment() {
      return evalJs(`(() => {
        const c=psdRegionController; const st=c.getState(); const region=st.regions.find(r=>r.id===st.activeId);
        const box=document.querySelector('#psdCreateRegionLayer .psd-region-box'); if(!region||!box) return {ok:false};
        const img=document.getElementById('psdCreateImage').getBoundingClientRect();
        const ov=document.getElementById('psdCreateRegionLayer').getBoundingClientRect();
        const b=box.getBoundingClientRect();
        const exp={left:img.left+region.rect[0]/st.imageWidth*img.width-ov.left,top:img.top+region.rect[1]/st.imageHeight*img.height-ov.top,right:img.left+region.rect[2]/st.imageWidth*img.width-ov.left,bottom:img.top+region.rect[3]/st.imageHeight*img.height-ov.top};
        const actual={left:b.left-ov.left,top:b.top-ov.top,right:b.left-ov.left+b.width,bottom:b.top-ov.top+b.height};
        return {ok:true,error:Math.max(...['left','top','right','bottom'].map(k=>Math.abs(actual[k]-exp[k]))),box:{left:b.left,top:b.top,width:b.width,height:b.height}};
      })()`);
    }

    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await cdp.send('Page.navigate', { url: `http://127.0.0.1:${port}/static/smart-canvas.html?id=canvas-test` });
    await waitFor("document.readyState === 'complete' && typeof nodes !== 'undefined' && nodes.length === 1 && !!document.querySelector('.image-node[data-id=\"src-mock\"]')");
    await sleep(500);
    console.log('BOOT_OK', JSON.stringify({ pageErrors, unknown: mock.unknownApis, requests: mock.requests.length }));
    await screenshot('p4-prod-00-boot.png');
    check('P4-07 生产页面在隔离环境中加载成功', pageErrors.length === 0, JSON.stringify(pageErrors.slice(0, 5)));
    check('P4-07 隔离页面无任何外部主机请求', externalRequests.length === 0, JSON.stringify(externalRequests));

    // 1) 通过正式图片工具栏打开创建弹窗
    const sourceBox = await evalJs("(() => { const r=document.querySelector('.image-node[data-id=\"src-mock\"]').getBoundingClientRect(); return {x:r.left+r.width/2,y:r.top+r.height/2,w:r.width,h:r.height}; })()");
    check('正式画布内存合成源节点已渲染', sourceBox.w > 50 && sourceBox.h > 50, JSON.stringify(sourceBox));
    await clickAt({ x: sourceBox.x, y: sourceBox.y });
    await waitFor("(() => { const b=document.querySelector('[data-image-toolbar-action=\"psd\"]'); if(!b) return false; const r=b.getBoundingClientRect(); return r.width>0 && r.height>0; })()");
    const toolbarButton = await evalJs("(() => { const b=document.querySelector('[data-image-toolbar-action=\"psd\"]'); const r=b.getBoundingClientRect(); return {x:r.left+r.width/2,y:r.top+r.height/2,disabled:b.disabled,title:b.textContent.trim()}; })()");
    check('正式图片工具栏出现可用图层拆分入口', toolbarButton.disabled === false && toolbarButton.title.includes('图层拆分'), JSON.stringify(toolbarButton));
    await clickAt({ x: toolbarButton.x, y: toolbarButton.y });
    await waitFor("document.getElementById('psdCreateModal').classList.contains('open') && !!psdRegionController && !!psdRegionController.getState() && psdRegionController.getState().imageWidth === 1600");
    await sleep(220);
    const dialogState = await evalJs(`(() => { const b=document.getElementById('psdCreateModeRegion'); const r=b.getBoundingClientRect(); const modal=document.querySelector('#psdCreateModal .psd-create-panel').getBoundingClientRect(); return {mode:psdCreateMode, hidden:b.hidden, disabled:b.disabled, visible:r.width>0&&r.height>0, pressed:b.getAttribute('aria-pressed'), text:b.textContent.trim(), modal:{left:modal.left,top:modal.top,right:modal.right,bottom:modal.bottom}, sourceUrl:psdRegionController.getState()&&document.getElementById('psdCreateImage').currentSrc}; })()`);
    check('P4-07 正式弹窗默认智能模式且框选入口可见可用', dialogState.mode === 'smart' && dialogState.visible && !dialogState.hidden && !dialogState.disabled && dialogState.pressed === 'false' && dialogState.text.includes('框选拆分'), JSON.stringify(dialogState));
    await screenshot('p4-prod-01-dialog-smart.png');

    // 2) 智能模式下主预览滚轮缩放，再切框选模式，视图必须交接
    const beforeSmartZoom = await imageRectInfo();
    const anchor = srcPoint(beforeSmartZoom, 320, 320);
    await mouse('mouseWheel', anchor.x, anchor.y, { deltaX: 0, deltaY: -120 });
    await sleep(180);
    const afterSmartZoom = await imageRectInfo();
    check('智能模式下生产主预览滚轮缩放生效', afterSmartZoom.width > beforeSmartZoom.width * 1.1, `${beforeSmartZoom.width} -> ${afterSmartZoom.width}`);
    await clickElement('#psdCreateModeRegion');
    await waitFor("psdCreateMode === 'region' && !!psdRegionController && !document.getElementById('psdCreateRegionLayer').hidden");
    await sleep(120);
    const regionEntered = await evalJs(`(() => { const c=psdRegionController; const img=document.getElementById('psdCreateImage').getBoundingClientRect(); const b=document.getElementById('psdCreateModeRegion'); return {mode:psdCreateMode,pressed:b.getAttribute('aria-pressed'),active:b.classList.contains('active'),panelHidden:document.getElementById('psdCreateRegionPanel').hidden,layerHidden:document.getElementById('psdCreateRegionLayer').hidden,stageClass:document.getElementById('psdCreateStage').className,view:c.getViewState(),ratio:img.width/document.getElementById('psdCreateImage').naturalWidth,runDisabled:document.getElementById('psdCreateRun').disabled}; })()`);
    check('正式框选入口切换后接管预览变换并禁用未画框提交', regionEntered.mode === 'region' && regionEntered.pressed === 'true' && regionEntered.active && !regionEntered.panelHidden && !regionEntered.layerHidden && regionEntered.stageClass.includes('is-region-mode') && near(regionEntered.view.scale, regionEntered.ratio, 0.002) && regionEntered.runDisabled === true, JSON.stringify(regionEntered));
    await screenshot('p4-prod-02-region-empty.png');

    // 3) 真实鼠标在正式弹窗画框、输入说明并核对投影
    let info = await imageRectInfo();
    await drag(srcPoint(info, 200, 220), srcPoint(info, 440, 420), 9);
    await waitFor("psdRegionController.getState().regions.length === 1");
    await sleep(180);
    const selectedState = await evalJs("(() => { const c=psdRegionController; const s=c.getState(); return {rect:s.regions[0].rect.slice(),ordinal:s.regions[0].ordinal,id:s.regions[0].id,thumbs:document.querySelectorAll('.psd-region-thumb').length,handles:document.querySelectorAll('#psdCreateRegionLayer .psd-region-handle').length,runDisabled:document.getElementById('psdCreateRun').disabled}; })()");
    check('P4-07 正式弹窗真实鼠标画框生成 R1', rectNear(selectedState.rect, [200, 220, 440, 420], 1.3) && selectedState.ordinal === 1 && selectedState.id === 'region-1' && selectedState.thumbs === 1 && selectedState.handles === 4, JSON.stringify(selectedState));
    check('正式框选有效后开始拆分按钮恢复可用', selectedState.runDisabled === false, JSON.stringify(selectedState));
    let aligned = await overlayAlignment();
    check('正式弹窗选区覆盖层与原图投影对齐', aligned.ok && aligned.error <= 0.8, JSON.stringify(aligned));
    await clickElement('#psdCreateRegionPrompt');
    await cdp.send('Input.insertText', { text: '只提取左侧主体，保留原位，补全背景。' });
    await sleep(140);
    const typed = await evalJs("(() => { const c=psdRegionController; return {desc:c.getState().regions[0].description,value:document.getElementById('psdCreateRegionPrompt').value,runDisabled:document.getElementById('psdCreateRun').disabled}; })()");
    check('正式弹窗真实输入写入框选草稿且不改编号', typed.desc === '只提取左侧主体，保留原位，补全背景。' && typed.value === typed.desc && typed.runDisabled === false, JSON.stringify(typed));
    await screenshot('p4-prod-03-region-selected.png');

    // 4) 三模式切换保留草稿，主预览与框选视图双向交接
    await clickElement('#psdCreateModeDescribe');
    await waitFor("psdCreateMode === 'describe' && !document.getElementById('psdCreatePromptField').hidden && document.getElementById('psdCreateRegionPanel').hidden");
    const describeCheck = await evalJs("(() => ({mode:psdCreateMode,regionState:psdRegionController.getState().regions[0],promptValue:document.getElementById('psdCreatePrompt').value,runDisabled:document.getElementById('psdCreateRun').disabled}))()");
    check('切按描述：框选草稿保留、区域覆盖层收起、普通描述独立', describeCheck.mode === 'describe' && rectNear(describeCheck.regionState.rect, selectedState.rect, 0.01) && describeCheck.regionState.description.includes('只提取左侧主体') && describeCheck.promptValue === '' && describeCheck.runDisabled === false, JSON.stringify({ mode: describeCheck.mode, promptValue: describeCheck.promptValue, runDisabled: describeCheck.runDisabled }));
    await clickElement('#psdCreatePrompt');
    await cdp.send('Input.insertText', { text: '普通描述草稿不进入框选' });
    await sleep(120);
    const beforeDescribeZoom = await imageRectInfo();
    await mouse('mouseWheel', beforeDescribeZoom.left + beforeDescribeZoom.width / 2, beforeDescribeZoom.top + beforeDescribeZoom.height / 2, { deltaX: 0, deltaY: -120 });
    await sleep(150);
    const afterDescribeZoom = await imageRectInfo();
    check('离开框选后普通预览滚轮重新由主视图处理', afterDescribeZoom.width > beforeDescribeZoom.width * 1.1, `${beforeDescribeZoom.width} -> ${afterDescribeZoom.width}`);
    await clickElement('#psdCreateModeSmart');
    await waitFor("psdCreateMode === 'smart' && document.getElementById('psdCreatePromptField').hidden");
    const smartCheck = await evalJs("(() => ({mode:psdCreateMode,regionState:psdRegionController.getState().regions[0],textareaValue:document.getElementById('psdCreateRegionPrompt').value,promptHidden:document.getElementById('psdCreatePromptField').hidden,ordinary:document.getElementById('psdCreatePrompt').value,smartPressed:document.getElementById('psdCreateModeSmart').getAttribute('aria-pressed'),regionPressed:document.getElementById('psdCreateModeRegion').getAttribute('aria-pressed')}))()");
    check('切智能：三模式状态互斥，框选与普通描述草稿各自保留', smartCheck.mode === 'smart' && smartCheck.promptHidden === true && smartCheck.textareaValue.includes('只提取左侧主体') && smartCheck.ordinary === '普通描述草稿不进入框选' && smartCheck.smartPressed === 'true' && smartCheck.regionPressed === 'false' && rectNear(smartCheck.regionState.rect, selectedState.rect, 0.01), JSON.stringify({ mode: smartCheck.mode, promptHidden: smartCheck.promptHidden, ordinary: smartCheck.ordinary, smartPressed: smartCheck.smartPressed, regionPressed: smartCheck.regionPressed }));
    await clickElement('#psdCreateModeRegion');
    await waitFor("psdCreateMode === 'region' && !document.getElementById('psdCreateRegionLayer').hidden");
    await sleep(160);
    const backRegion = await evalJs(`(() => { const c=psdRegionController; const s=c.getState(); const b=document.getElementById('psdCreateModeRegion'); return {mode:psdCreateMode,rect:s.regions[0].rect.slice(),desc:s.regions[0].description,value:document.getElementById('psdCreateRegionPrompt').value,ordinary:document.getElementById('psdCreatePrompt').value,pressed:b.getAttribute('aria-pressed'),view:c.getViewState(),imgRatio:document.getElementById('psdCreateImage').getBoundingClientRect().width/document.getElementById('psdCreateImage').naturalWidth,runDisabled:document.getElementById('psdCreateRun').disabled}; })()`);
    check('切回框选：恢复原框、编号与文本并同步当前预览倍率', backRegion.mode === 'region' && rectNear(backRegion.rect, selectedState.rect, 0.01) && backRegion.desc.includes('只提取左侧主体') && backRegion.value === backRegion.desc && backRegion.ordinary === '普通描述草稿不进入框选' && backRegion.pressed === 'true' && near(backRegion.view.scale, backRegion.imgRatio, 0.002) && backRegion.runDisabled === false, JSON.stringify({ mode: backRegion.mode, rect: backRegion.rect, desc: backRegion.desc, pressed: backRegion.pressed, viewScale: backRegion.view.scale, imgRatio: backRegion.imgRatio, runDisabled: backRegion.runDisabled }));
    aligned = await overlayAlignment();
    check('三模式往返后选区覆盖层仍对齐', aligned.ok && aligned.error <= 0.8, JSON.stringify(aligned));

    // 5) 框选视图滚轮缩放；清单四项与生产输出设置联动
    const stageCenter = await evalJs("(() => { const r=document.getElementById('psdCreateStage').getBoundingClientRect(); return {x:r.left+r.width/2,y:r.top+r.height/2}; })()");
    const viewBeforeWheel = await evalJs("psdRegionController.getViewState()");
    await mouse('mouseWheel', stageCenter.x, stageCenter.y, { deltaX: 0, deltaY: -120 });
    await sleep(150);
    const viewAfterWheel = await evalJs("psdRegionController.getViewState()");
    aligned = await overlayAlignment();
    check('正式页面框选视图滚轮缩放且覆盖层随动', viewAfterWheel.scale > viewBeforeWheel.scale * 1.05 && aligned.ok && aligned.error <= 0.8, JSON.stringify({ before: viewBeforeWheel.scale, after: viewAfterWheel.scale, aligned }));
    await evalJs("(() => { const t=document.getElementById('psdCreateRegionPrompt'); t.focus(); t.value='鲤鱼\\nK\\n仙鹤\\n福娃'; t.dispatchEvent(new Event('input',{bubbles:true})); })()");
    await sleep(100);
    await clickElement('#psdCreateRegionListMode');
    await sleep(120);
    await clickElement('#psdCreateSettingsToggle');
    await waitFor("!document.getElementById('psdCreateSettingsPopover').hidden");
    await evalJs("(() => { const m=document.getElementById('psdCreateMaxImagesMode'); m.value='custom'; m.dispatchEvent(new Event('change',{bubbles:true})); const i=document.getElementById('psdCreateMaxImagesInput'); i.value='4'; i.dispatchEvent(new Event('input',{bubbles:true})); })()");
    await sleep(160);
    const blocked = await evalJs("(() => ({mode:psdCreateMaxImagesMode,format:psdRegionController.getState().regions[0].format,disabled:document.getElementById('psdCreateRun').disabled,warning:document.getElementById('psdCreateRegionWarning').textContent,runText:document.getElementById('psdCreateRun').textContent.trim()}))()");
    check('正式页面清单四项＋上限 4 与主提交按钮实时联动', blocked.mode === 'custom' && blocked.format === 'list' && blocked.disabled === true && blocked.warning.includes('至少需要 5'), JSON.stringify(blocked));
    await evalJs("(() => { const i=document.getElementById('psdCreateMaxImagesInput'); i.value='5'; i.dispatchEvent(new Event('input',{bubbles:true})); })()");
    await sleep(160);
    const allowed = await evalJs("(() => ({disabled:document.getElementById('psdCreateRun').disabled,warning:document.getElementById('psdCreateRegionWarning').textContent,runText:document.getElementById('psdCreateRun').textContent.trim(),detailsOpen:document.getElementById('psdCreateRegionPreviewDetails').open}))()");
    check('上限改 5 后按钮恢复且保持正式“开始拆分”文案', allowed.disabled === false && allowed.runText.includes('开始拆分') && allowed.detailsOpen === false, JSON.stringify(allowed));
    const regionSnapshot = await evalJs("(() => JSON.parse(JSON.stringify(psdRegionController.getState())))()");
    const description = '鲤鱼\nK\n仙鹤\n福娃';
    const expectedPrompt = R.composePrompt({ state: regionSnapshot, text: description, format: 'list' }).prompt;
    await clickElement('#psdCreateSettingsToggle');
    await waitFor("document.getElementById('psdCreateSettingsPopover').hidden");

    // 6) 单次真实生产提交（本地替身截获，无外联）
    const opsBefore = mock.operations.length;
    await clickElement('#psdCreateRun');
    await waitUntil(() => mock.psdPosts.length === 1 && mock.operations.length > opsBefore, 'PSD submit should hit local mock once', 8000);
    await waitFor("!document.getElementById('psdCreateModal').classList.contains('open') && psdRegionController.getState() === null && nodes.some(n=>n.type==='smart-psd')", 8000);
    await sleep(220);
    const submitted = await evalJs("(() => { const n=nodes.find(n=>n.type==='smart-psd'); return {id:n.id,pending:n.pending,pendingTasks:(n.pendingTasks||[]).map(t=>({taskId:t.taskId,serverManaged:t.serverManaged,kind:t.kind})),running:n.running,modalOpen:document.getElementById('psdCreateModal').classList.contains('open'),mode:psdCreateMode,reviewSize:psdResultReviewRecords.size,reviewRecord:JSON.parse(JSON.stringify([...psdResultReviewRecords.entries()]))}; })()");
    const payload = mock.psdPosts[0];
    const newOps = mock.operations.slice(opsBefore);
    check('正式单框提交只发一次本地模拟 POST', mock.psdPosts.length === 1);
    check('正式保存操作先用生产窄操作写出新 PSD 节点与来源入边', newOps.some(op => op.body?.kind === 'node_create' && op.body?.node?.type === 'smart-psd' && op.body?.node?.id === payload.node_id) && newOps.some(op => op.body?.kind === 'connection_add' && op.body?.fields?.connection?.from === 'src-mock' && op.body?.fields?.connection?.to === payload.node_id), JSON.stringify(newOps.map(op => ({ kind: op.body?.kind, id: op.body?.node_id || op.body?.fields?.connection?.to }))));
    const expectedKeys = ['batch_id', 'batch_index', 'canvas_id', 'log_run', 'log_started_at', 'max_images', 'node_id', 'prompt', 'resolution', 'source_url'].sort();
    check('正式请求使用框选完成文本、清单上限 5、同一 source_url 且无新增字段', payload.canvas_id === 'canvas-test' && payload.node_id === submitted.id && payload.source_url === '/mock/source.svg' && payload.prompt === expectedPrompt && payload.log_run.prompt === expectedPrompt && payload.prompt.includes('将鲤鱼、K、仙鹤、福娃分别拆为4个独立透明图层') && payload.resolution === 'auto' && payload.max_images === 5 && payload.log_run.settings.resolution === 'auto' && payload.log_run.settings.max_images === 5 && JSON.stringify(Object.keys(payload).sort()) === JSON.stringify(expectedKeys), JSON.stringify({ keys: Object.keys(payload).sort(), max_images: payload.max_images, node_id: payload.node_id, prompt: payload.prompt.slice(0, 140) }));
    check('正式提交后节点只登记 mock-task-1，会话清空且只保留临时几何复核', submitted.pending === 1 && submitted.running === false && submitted.pendingTasks.length === 1 && submitted.pendingTasks[0].taskId === 'mock-task-1' && submitted.pendingTasks[0].serverManaged === true && submitted.modalOpen === false && submitted.mode === 'smart' && submitted.reviewSize === 1 && !JSON.stringify(submitted.reviewRecord).includes('只提取左侧主体') && !JSON.stringify(submitted.reviewRecord).includes('普通描述草稿'), JSON.stringify(submitted));
    await screenshot('p4-prod-04-after-submit.png');
    await waitUntil(() => mock.pollGets.some(url => url.includes('mock-task-1')), 'real client poll should query local mock', 5000);
    check('正式客户端轮询走本地模拟端点', mock.pollGets.some(url => url.includes('mock-task-1')), JSON.stringify(mock.pollGets));

    // 7) P4-06 位置提示在真实结果节点的视觉与只读性（结果由本地构造，非真实模型）
    await evalJs(`(() => { const n=nodes.find(n=>n.type==='smart-psd'); delete n.pendingTasks; n.pending=0; n.running=false; delete n.lastRunError; n.psd={taskId:'mock-task-1',source:{url:'/mock/source.svg',name:'source.svg'},size:{width:1600,height:1000},layers:[{id:'base_0',name:'背景',url:'/mock/source.svg',isBase:true,visible:true,x:0,y:0,width:1600,height:1000},{id:'layer_1',name:'左侧主体',url:'/mock/source.svg',isBase:false,visible:true,x:201,y:191,width:257,height:255}],mergedFile:{url:'/mock/source.svg'}}; selectedId=n.id; selectedIds=[]; render(); })()`);
    await waitFor("!!document.querySelector('.psd-review-hint')", 5000);
    await sleep(200);
    const hint = await evalJs("(() => { const el=document.querySelector('.psd-review-hint'); const r=el.getBoundingClientRect(); const n=nodes.find(n=>n.type==='smart-psd'); const card=document.querySelector('.image-node[data-id=\"'+n.id+'\"]'); const cr=card?card.getBoundingClientRect():null; return {state:el.dataset.psdReviewState,text:el.textContent,pointer:getComputedStyle(el).pointerEvents,position:getComputedStyle(el).position,rect:{left:r.left,top:r.top,right:r.right,bottom:r.bottom,width:r.width,height:r.height},card:cr?{left:cr.left,top:cr.top,right:cr.right,bottom:cr.bottom}:null,layers:n.psd.layers.map(l=>({id:l.id,x:l.x,y:l.y,width:l.width,height:l.height,isBase:l.isBase})),reviewRegion:psdResultReviewRecords.get('mock-task-1')?.region}; })()");
    check('真实结果卡显示只读几何位置提示且不修改图层', hint.state === 'candidates' && hint.text.includes('位置初核') && hint.text.includes('仅作辅助') && hint.pointer === 'none' && hint.position === 'absolute' && hint.layers.length === 2 && hint.layers[1].x === 201 && hint.layers[1].y === 191 && hint.layers[1].width === 257 && hint.layers[1].height === 255 && hint.reviewRegion === null && hint.rect.width > 100 && hint.rect.height > 20, JSON.stringify(hint));
    await screenshot('p4-prod-05-result-review-hint.png');
    const createdId = submitted.id;
    await clickElement(`.image-node[data-id="${createdId}"] [data-psd-action="open-editor"]`);
    await waitFor("document.getElementById('psdEditModal').classList.contains('open') && document.querySelectorAll('#psdLayerList .psd-layer-row').length === 2", 5000);
    check('旧结果图层编辑弹窗仍可打开并显示全部 2 层', await evalJs("document.querySelectorAll('#psdLayerList .psd-layer-row').length === 2 && nodes.find(n=>n.type==='smart-psd').psd.layers.length === 2"));
    await screenshot('p4-prod-06-result-editor.png');
    await clickElement('#psdEditClose');
    await waitFor("!document.getElementById('psdEditModal').classList.contains('open')");

    // 8) 再次从正式工具栏打开：新会话清空框选草稿
    const sourceBox2 = await evalJs("(() => { const r=document.querySelector('.image-node[data-id=\"src-mock\"]').getBoundingClientRect(); return {x:r.left+r.width/2,y:r.top+r.height/2,w:r.width,h:r.height}; })()");
    await clickAt({ x: sourceBox2.x, y: sourceBox2.y });
    await waitFor("(() => { const b=document.querySelector('[data-image-toolbar-action=\"psd\"]'); if(!b) return false; const r=b.getBoundingClientRect(); return r.width>0 && r.height>0; })()");
    const toolbar2 = await evalJs("(() => { const b=document.querySelector('[data-image-toolbar-action=\"psd\"]'); const r=b.getBoundingClientRect(); return {x:r.left+r.width/2,y:r.top+r.height/2}; })()");
    await clickAt({ x: toolbar2.x, y: toolbar2.y });
    await waitFor("document.getElementById('psdCreateModal').classList.contains('open') && !!psdRegionController.getState() && psdRegionController.getState().regions.length === 0");
    await clickElement('#psdCreateModeRegion');
    await waitFor("psdCreateMode === 'region' && !!psdRegionController.getState()");
    await sleep(120);
    const reopened = await evalJs("(() => { const s=psdRegionController.getState(); return {regions:s.regions.length,next:s.nextOrdinal,textarea:document.getElementById('psdCreateRegionPrompt').value,thumbs:document.querySelectorAll('.psd-region-thumb').length,runDisabled:document.getElementById('psdCreateRun').disabled,ordinary:document.getElementById('psdCreatePrompt').value}; })()");
    check('关闭再开是新会话：旧框、文本、缩略图与普通草稿清空', reopened.regions === 0 && reopened.next === 1 && reopened.textarea === '' && reopened.thumbs === 0 && reopened.runDisabled === true && reopened.ordinary === '', JSON.stringify(reopened));
    await clickElement('#psdCreateClose');
    await waitFor("!document.getElementById('psdCreateModal').classList.contains('open') && psdRegionController.getState() === null");

    // 9) 多框：正式页面画三个框、一次提交、逐框位置初核
    await evalJs("openPsdCreateDialog(nodes.find(n=>n.id==='src-mock'))");
    await waitFor("document.getElementById('psdCreateModal').classList.contains('open') && !!psdRegionController.getState() && psdRegionController.getState().regions.length === 0");
    await clickElement('#psdCreateModeRegion');
    await waitFor("psdCreateMode === 'region' && !!psdRegionController.getState()");
    await sleep(180);

    const multiBoxes = [[150, 150, 350, 350], [600, 150, 800, 350], [150, 550, 350, 750]];
    for (const [x0, y0, x1, y1] of multiBoxes) {
      const info3 = await imageRectInfo();
      await drag(srcPoint(info3, x0, y0), srcPoint(info3, x1, y1), 9);
      await sleep(130);
    }
    await waitFor("psdRegionController.getState().regions.length === 3", 6000);
    const threeState = await evalJs("(() => { const s=psdRegionController.getState(); return {n:s.regions.length,ordinals:s.regions.map(r=>r.ordinal),boxes:document.querySelectorAll('#psdCreateRegionLayer .psd-region-box').length,thumbs:document.querySelectorAll('.psd-region-thumb').length,rejection:s.rejection}; })()");
    check('正式页面三个框并存、编号①②③', threeState.n === 3 && threeState.ordinals.join(',') === '1,2,3' && threeState.boxes === 3 && threeState.thumbs === 3, JSON.stringify(threeState));

    const multiTexts = ['只提取左侧标牌', '只提取中间数字', '只提取下方圆钮'];
    for (let index = 0; index < multiTexts.length; index += 1) {
      await evalJs(`document.querySelectorAll('#psdCreateRegionThumbnails .psd-region-thumb .psd-region-thumb-select')[${index}].click()`);
      await sleep(90);
      await evalJs(`(() => { const ta=document.getElementById('psdCreateRegionPrompt'); ta.value=${JSON.stringify(multiTexts[index])}; ta.dispatchEvent(new Event('input',{bubbles:true})); })()`);
      await sleep(90);
    }
    const multiDesc = await evalJs("(() => { const s=psdRegionController.getState(); return s.regions.map(r=>({ordinal:r.ordinal,desc:r.description})); })()");
    check('正式页面各框描述独立保存', JSON.stringify(multiDesc.map(r=>r.desc)) === JSON.stringify(multiTexts), JSON.stringify(multiDesc));

    await clickElement('#psdCreateSettingsToggle');
    await waitFor("!document.getElementById('psdCreateSettingsPopover').hidden");
    await evalJs("(() => { const m=document.getElementById('psdCreateMaxImagesMode'); m.value='custom'; m.dispatchEvent(new Event('change',{bubbles:true})); const i=document.getElementById('psdCreateMaxImagesInput'); i.value='3'; i.dispatchEvent(new Event('input',{bubbles:true})); })()");
    await sleep(200);
    const shortMax = await evalJs("(() => ({disabled:document.getElementById('psdCreateRun').disabled,warning:document.getElementById('psdCreateRegionWarning').textContent}))()");
    // 自由描述不估算数量：这里只能给提示，不能替他算「至少几张」，所以不拦提交。
    check('三框自由描述时给出输出张数提示但不误拦', shortMax.disabled === false && shortMax.warning.includes('最大输出张数'), JSON.stringify(shortMax));
    await evalJs("(() => { const i=document.getElementById('psdCreateMaxImagesInput'); i.value='3'; i.dispatchEvent(new Event('input',{bubbles:true})); })()");
    await sleep(200);
    // 数量可知时必须拦住：三个框都清空描述（空描述按「中心主体 1 个」计），
    // 三目标 + 底图 = 至少 4 张，上限 3 应被拦。
    for (let index = 0; index < 3; index += 1) {
      await evalJs(`document.querySelectorAll('#psdCreateRegionThumbnails .psd-region-thumb .psd-region-thumb-select')[${index}].click()`);
      await sleep(110);
      await evalJs("(() => { const ta=document.getElementById('psdCreateRegionPrompt'); ta.value=''; ta.dispatchEvent(new Event('input',{bubbles:true})); })()");
      await sleep(110);
    }
    await sleep(240);
    const blockKnown = await evalJs("(() => ({disabled:document.getElementById('psdCreateRun').disabled,warning:document.getElementById('psdCreateRegionWarning').textContent,descs:psdRegionController.getState().regions.map(r=>r.description)}))()");
    check('数量可知时张数不足被拦住', blockKnown.disabled === true && /至少需要|at least/.test(blockKnown.warning), JSON.stringify(blockKnown));

    // 恢复三段描述并把上限提到 4，准备提交
    for (let index = 0; index < 3; index += 1) {
      await evalJs(`document.querySelectorAll('#psdCreateRegionThumbnails .psd-region-thumb .psd-region-thumb-select')[${index}].click()`);
      await sleep(110);
      await evalJs(`(() => { const ta=document.getElementById('psdCreateRegionPrompt'); ta.value=${JSON.stringify(multiTexts[index])}; ta.dispatchEvent(new Event('input',{bubbles:true})); })()`);
      await sleep(110);
    }
    await evalJs("(() => { const i=document.getElementById('psdCreateMaxImagesInput'); i.value='4'; i.dispatchEvent(new Event('input',{bubbles:true})); })()");
    await sleep(220);
    await clickElement('#psdCreateSettingsToggle');
    await waitFor("document.getElementById('psdCreateSettingsPopover').hidden");

    const opsBeforeMulti = mock.operations.length;
    await clickElement('#psdCreateRun');
    await waitUntil(() => mock.psdPosts.length === 2 && mock.operations.length > opsBeforeMulti, 'multi PSD submit should hit local mock once', 9000);
    await waitFor("!document.getElementById('psdCreateModal').classList.contains('open')", 8000);
    await sleep(240);
    const multiPayload = mock.psdPosts[1];
    const multiNode = await evalJs("(() => { const n=nodes.find(x=>x.type==='smart-psd'); const entries=[...psdResultReviewRecords.entries()].map(([k,v])=>({key:k,regionCount:Array.isArray(v.regions)?v.regions.length:null,hasRegion:!!v.region,reviewIsNull:v.review===null})); const last=entries[entries.length-1]||null; const rec=[...psdResultReviewRecords.values()].slice(-1)[0]||null; return {taskId:n.pendingTasks?.[0]?.taskId, keys:entries.map(e=>e.key), entries, regions:rec?rec.regions:null, reviewNull:rec?rec.review===null:null}; })()");
    check('多框一次提交：请求只发一次且含三个区域说明',
      multiPayload.prompt.includes('区域1') && multiPayload.prompt.includes('区域2')
      && multiPayload.prompt.includes('区域3') && multiPayload.prompt.includes('只提取中间数字')
      && multiPayload.max_images === 4,
      JSON.stringify({ max_images: multiPayload.max_images, head: multiPayload.prompt.slice(0, 120) }));
    check('多框提交后复核记录保存三个选区几何', Array.isArray(multiNode.regions) && multiNode.regions.length === 3 && multiNode.reviewNull === true, JSON.stringify(multiNode));

    const multiTaskKey = await evalJs("[...psdResultReviewRecords.keys()].slice(-1)[0]");
    await evalJs(`(() => { const n=nodes.filter(x=>x.type==='smart-psd').slice(-1)[0]; delete n.pendingTasks; n.pending=0; n.running=false; delete n.lastRunError; n.psd={taskId:'${multiTaskKey}',source:{url:'/mock/source.svg',name:'source.svg'},size:{width:1600,height:1000},layers:[{id:'base_0',name:'背景',url:'/mock/source.svg',isBase:true,visible:true,x:0,y:0,width:1600,height:1000},{id:'layer_1',name:'标牌',url:'/mock/source.svg',isBase:false,visible:true,x:150,y:150,width:200,height:200},{id:'layer_2',name:'数字',url:'/mock/source.svg',isBase:false,visible:true,x:600,y:150,width:200,height:200},{id:'layer_3',name:'圆钮',url:'/mock/source.svg',isBase:false,visible:true,x:150,y:550,width:200,height:200}],mergedFile:{url:'/mock/source.svg'}}; render(); })()`);
    await waitFor("!!document.querySelector('.psd-review-hint')", 5000);
    await sleep(240);
    const multiHint = await evalJs("(() => { const els=[...document.querySelectorAll('.psd-review-hint')]; const el=els[els.length-1]; const psdnodes=nodes.filter(x=>x.type==='smart-psd'); const last=psdnodes[psdnodes.length-1]; const rec=[...psdResultReviewRecords.entries()].slice(-1)[0]; return {count:els.length,text:el?el.textContent:'',state:el?el.dataset.psdReviewState:'',nodeId:last?.id, recordNodeId:rec?rec[1].nodeId:null, recordCanvasId:rec?rec[1].canvasId:null, canvasId:typeof canvasId!=='undefined'?canvasId:null, taskId:last?.psd?.taskId}; })()");
    check('多框结果逐框位置初核', multiHint.text.includes('3 个选区中') && multiHint.text.includes('发现前景层'), JSON.stringify(multiHint));
    await screenshot('p4-prod-08-multi-regions.png');

    // 9) 实际生产页面窄屏英文深色（使用同一生产入口函数，验证双语与窄屏）
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: false });
    await evalJs("StudioI18n.set('en')");
    await evalJs("openPsdCreateDialog(nodes.find(n=>n.id==='src-mock'))");
    await waitFor("document.getElementById('psdCreateModal').classList.contains('open') && !!psdRegionController.getState() && psdRegionController.getState().imageWidth === 1600");
    await clickElement('#psdCreateModeRegion');
    await waitFor("psdCreateMode === 'region' && !document.getElementById('psdCreateRegionLayer').hidden");
    await sleep(220);
    const mobile = await evalJs(`(() => { const b=document.getElementById('psdCreateModeRegion'); const outer=document.querySelector('#psdCreateModal .psd-create-panel').getBoundingClientRect(); const run=document.getElementById('psdCreateRun').getBoundingClientRect(); const details=document.getElementById('psdCreateRegionPreviewDetails').getBoundingClientRect(); const body=document.querySelector('#psdCreateModal .psd-create-body'); return {lang:StudioI18n.lang(),buttonText:b.textContent.trim(),runText:document.getElementById('psdCreateRun').textContent.trim(),scrollWidth:document.documentElement.scrollWidth,innerWidth:innerWidth,outer:{left:outer.left,right:outer.right,top:outer.top,bottom:outer.bottom},run:{left:run.left,right:run.right,top:run.top,bottom:run.bottom},details:{top:details.top,bottom:details.bottom},body:{overflow:getComputedStyle(body).overflowY,scrollHeight:body.scrollHeight,clientHeight:body.clientHeight},placeholder:document.getElementById('psdCreateRegionPrompt').placeholder}; })()`);
    check('正式页面 390px 英文切换生效且单框入口/主按钮都在可视范围', mobile.lang === 'en' && mobile.buttonText === 'Box Split' && mobile.runText.includes('Start Split') && mobile.scrollWidth <= mobile.innerWidth && mobile.outer.left >= 0 && mobile.outer.right <= mobile.innerWidth && mobile.run.right <= mobile.outer.right + 1 && mobile.run.bottom <= 844 && mobile.placeholder.includes('Optional'), JSON.stringify(mobile));
    await clickElement('#psdCreateSettingsToggle');
    await waitFor("!document.getElementById('psdCreateSettingsPopover').hidden");
    const mobileSettings = await evalJs("(() => { const p=document.getElementById('psdCreateSettingsPopover'); const r=p.getBoundingClientRect(); const hit=document.elementFromPoint(r.left+r.width/2,r.top+10); return {left:r.left,right:r.right,top:r.top,bottom:r.bottom,hitInside:!!hit&&p.contains(hit)}; })()");
    check('正式页面窄屏输出设置向上展开在视口内且可命中', mobileSettings.left >= 0 && mobileSettings.right <= 390 && mobileSettings.top >= 0 && mobileSettings.bottom <= 844 && mobileSettings.hitInside, JSON.stringify(mobileSettings));
    await clickElement('#psdCreateSettingsToggle');
    await screenshot('p4-prod-07-mobile-en.png');

    check('正式页面交互全程无未捕获 JS 异常', pageErrors.length === 0, JSON.stringify(pageErrors.slice(0, 8)));
    check('正式页面隔离流程无任何外部主机请求', externalRequests.length === 0, JSON.stringify(externalRequests));
    fs.writeFileSync(path.join(OUT_DIR, 'production-report.json'), JSON.stringify({
      testedAt: new Date().toISOString(), results, pageErrors, externalRequests, unknownApis: mock.unknownApis,
      requests: mock.requests, psdPosts: mock.psdPosts, operations: mock.operations, pollGets: mock.pollGets,
    }, null, 2));
    console.log(`ALL PASS ${results.length}`);
    cdp.close();
  } finally {
    cleanup();
  }
}
main().then(() => process.exit(0)).catch(error => { console.error(error.stack || error); process.exitCode = 1; });
