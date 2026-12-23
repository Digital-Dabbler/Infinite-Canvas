/*
 * P4 第一轮真实浏览器检查（仅本地隔离测试壳）。
 * 依赖：本机 Chrome、Node 内置 http/WebSocket/fetch；不联网、不调用生成、不改绘制数据。
 */
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const OUT_DIR = path.resolve(process.argv[2] || path.join(ROOT, 'rh-output', 'p4-evidence'));
const CHROME = process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const results = [];
function check(name, condition, detail) {
  const ok = Boolean(condition);
  results.push({ name, ok, detail: detail === undefined ? '' : String(detail) });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok || detail === undefined ? '' : ' :: ' + detail}`);
  if (!ok) throw new Error(`check failed: ${name}${detail === undefined ? '' : ' :: ' + detail}`);
}
function near(a, b, tolerance = 1) { return Math.abs(Number(a) - Number(b)) <= tolerance; }
function rectsNear(a, b, tolerance = 1.2) { return a.every((v, i) => near(v, b[i], tolerance)); }

function startStaticServer() {
  const server = http.createServer((req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); res.end(); return; }
    let pathname;
    try { pathname = decodeURIComponent(new URL(req.url, 'http://127.0.0.1').pathname); }
    catch (_) { res.writeHead(400); res.end(); return; }
    const target = path.resolve(ROOT, '.' + pathname);
    if (!target.startsWith(ROOT + path.sep) && target !== ROOT) { res.writeHead(403); res.end(); return; }
    if (!fs.existsSync(target) || !fs.statSync(target).isFile()) { res.writeHead(404); res.end('not found'); return; }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(target).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    if (req.method === 'HEAD') { res.end(); return; }
    fs.createReadStream(target).pipe(res);
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

class CDP {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.seq = 0;
    this.pending = new Map();
    this.opened = new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve, { once: true });
      this.ws.addEventListener('error', reject, { once: true });
    });
    this.ws.addEventListener('message', event => {
      const message = JSON.parse(String(event.data));
      if (message.id && this.pending.has(message.id)) {
        const { resolve, reject } = this.pending.get(message.id);
        this.pending.delete(message.id);
        if (message.error) reject(new Error(`${message.error.message || 'CDP error'}`));
        else resolve(message.result || {});
      }
    });
  }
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
  const geometryErrors = {};
  const viewportsTested = [];
  const { server, port: webPort } = await startStaticServer();
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'p4-chrome-'));
  const chrome = spawn(CHROME, [
    '--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-first-run', '--no-default-browser-check',
    '--disable-extensions', '--disable-background-networking', '--disable-component-update', '--disable-sync',
    '--mute-audio', '--remote-debugging-port=0', '--remote-allow-origins=*', `--user-data-dir=${profile}`,
    '--window-size=1440,900', 'about:blank',
  ], { stdio: 'ignore', windowsHide: true });
  const cleanup = () => {
    try { chrome.kill(); } catch (_) {}
    try { server.close(); } catch (_) {}
    setTimeout(() => { try { fs.rmSync(profile, { recursive: true, force: true }); } catch (_) {} }, 300);
  };
  try {
    if (!fs.existsSync(CHROME)) throw new Error(`Chrome not found: ${CHROME}`);
    const portFile = path.join(profile, 'DevToolsActivePort');
    let debugPort = 0;
    for (let i = 0; i < 100; i += 1) {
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

    async function evalJs(expression, awaitPromise = false) {
      const result = await cdp.send('Runtime.evaluate', { expression, awaitPromise, returnByValue: true, userGesture: true });
      if (result.exceptionDetails) {
        const description = result.exceptionDetails.exception?.description || result.exceptionDetails.text || 'evaluate failed';
        throw new Error(description);
      }
      return result.result?.value;
    }
    async function waitFor(expression, timeoutMs = 8000) {
      const deadline = Date.now() + timeoutMs;
      let lastError = '';
      while (Date.now() < deadline) {
        try {
          if (await evalJs(expression)) return true;
        } catch (error) { lastError = error.message; }
        await sleep(80);
      }
      throw new Error(`waitFor timeout: ${expression} ${lastError}`);
    }
    async function viewport(width, height) {
      await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
      viewportsTested.push(`${width}x${height}`);
    }
    async function navigate(query) {
      const url = `http://127.0.0.1:${webPort}/tests/p4/psd-region-prototype.html${query || ''}`;
      await cdp.send('Page.navigate', { url });
      await waitFor("document.readyState === 'complete' && !!window.__P4Prototype && !!window.__P4Prototype.controller && !!window.__P4Prototype.controller.getState() && document.getElementById('psdCreateModal').classList.contains('open')");
      await sleep(180);
    }
    async function screenshot(name) {
      await sleep(120);
      const shot = await cdp.send('Page.captureScreenshot', { format: 'png', fromSurface: true, captureBeyondViewport: false });
      const file = path.join(OUT_DIR, name);
      fs.writeFileSync(file, Buffer.from(shot.data, 'base64'));
      console.log(`SHOT ${file}`);
      return file;
    }
    async function mouse(type, x, y, extra = {}) {
      await cdp.send('Input.dispatchMouseEvent', { type, x, y, ...extra });
    }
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
      await sleep(80);
    }
    async function clickElement(selector) {
      const center = await evalJs(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return null; const r = el.getBoundingClientRect(); return {x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height}; })()`);
      if (!center || center.w <= 0 || center.h <= 0) throw new Error(`element not clickable: ${selector}`);
      await mouse('mouseMoved', center.x, center.y, { button: 'none', buttons: 0 });
      await mouse('mousePressed', center.x, center.y, { button: 'left', buttons: 1, clickCount: 1 });
      await mouse('mouseReleased', center.x, center.y, { button: 'left', buttons: 0, clickCount: 1 });
      await sleep(90);
    }
    async function key(key, code, vk, modifiers = 0, text) {
      await cdp.send('Input.dispatchKeyEvent', {
        type: text ? 'keyDown' : 'rawKeyDown', key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk,
        modifiers, text: text || '', unmodifiedText: text || '',
      });
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers });
      await sleep(80);
    }
    async function imageInfo() {
      return evalJs(`(() => {
        const img = document.getElementById('psdCreateImage').getBoundingClientRect();
        const st = window.__P4Prototype.controller.getState();
        return {left: img.left, top: img.top, width: img.width, height: img.height, W: st.imageWidth, H: st.imageHeight};
      })()`);
    }
    function srcPoint(info, x, y) {
      return { x: info.left + (x / info.W) * info.width, y: info.top + (y / info.H) * info.height };
    }
    async function rectsAligned() {
      return evalJs(`(() => {
        const c = window.__P4Prototype.controller;
        const st = c.getState();
        const box = document.querySelector('#psdCreateRegionLayer .psd-region-box');
        if (!box || !st) return {ok: false, reason: 'missing'};
        const region = st.regions.find(r => r.id === st.activeId);
        if (!region) return {ok: true, noRegion: true};
        const img = document.getElementById('psdCreateImage').getBoundingClientRect();
        const ov = document.getElementById('psdCreateRegionLayer').getBoundingClientRect();
        const b = box.getBoundingClientRect();
        const expLeft = img.left + region.rect[0] / st.imageWidth * img.width - ov.left;
        const expTop = img.top + region.rect[1] / st.imageHeight * img.height - ov.top;
        const expRight = img.left + region.rect[2] / st.imageWidth * img.width - ov.left;
        const expBottom = img.top + region.rect[3] / st.imageHeight * img.height - ov.top;
        const actualLeft = b.left - ov.left, actualTop = b.top - ov.top;
        const actualRight = actualLeft + b.width, actualBottom = actualTop + b.height;
        return {ok: true, error: Math.max(Math.abs(actualLeft-expLeft), Math.abs(actualTop-expTop), Math.abs(actualRight-expRight), Math.abs(actualBottom-expBottom)), box: {x:b.left,y:b.top,w:b.width,h:b.height}};
      })()`);
    }

    // ---------- 桌面中文深色：未画框 ----------
    await viewport(1440, 900);
    await navigate('?lang=zh&theme=dark');
    check('P4-A 初始：图片加载且无选区', await evalJs("window.__P4Prototype.controller.getState().regions.length === 0 && document.getElementById('psdCreateImage').naturalWidth === 1600"));
    check('P4-A 初始：框选模式激活、描述区隐藏、确认禁用', await evalJs("document.getElementById('psdCreateModeRegion').getAttribute('aria-pressed')==='true' && document.getElementById('psdCreatePromptField').hidden && document.getElementById('psdCreateRun').disabled"));
    const emptyWarning = await evalJs("document.getElementById('psdCreateRegionWarning').textContent");
    check('P4-A 初始：有空选区提示', emptyWarning.includes('请先框选'), emptyWarning);
    await screenshot('p4-01-empty.png');

    await evalJs('window.__P4Prototype.startTracking()');
    // ---------- 真实鼠标画框 ----------
    let info = await imageInfo();
    const start = srcPoint(info, 200, 220);
    const end = srcPoint(info, 440, 420);
    await drag(start, end, 10);
    await waitFor('window.__P4Prototype.controller.getState().regions.length === 1');
    let snapshot = await evalJs(`(() => { const s=window.__P4Prototype.controller.getState(); return {regions:s.regions, activeId:s.activeId, nextOrdinal:s.nextOrdinal, history:s.history.length, runDisabled:document.getElementById('psdCreateRun').disabled, boxes:document.querySelectorAll('#psdCreateRegionLayer .psd-region-box').length, handles:document.querySelectorAll('#psdCreateRegionLayer .psd-region-handle').length, thumbs:document.querySelectorAll('#psdCreateRegionThumbnails .psd-region-thumb').length, badge:document.querySelector('#psdCreateRegionLayer .psd-region-badge')?.textContent, textareaDisabled:document.getElementById('psdCreateRegionPrompt').disabled}; })()`);
    check('Q02/Q03 鼠标四向画框得到 R1（误差≤1原图像素）', rectsNear(snapshot.regions[0].rect, [200, 220, 440, 420], 1.1), JSON.stringify(snapshot.regions[0].rect));
    check('Q08/Q10 初始选区编号①、可撤销且只生成1层', snapshot.regions.length === 1 && snapshot.regions[0].ordinal === 1 && snapshot.activeId === 'region-1' && snapshot.nextOrdinal === 2 && snapshot.history === 1 && snapshot.thumbs === 1 && snapshot.badge === '①', JSON.stringify({active:snapshot.activeId,next:snapshot.nextOrdinal,hist:snapshot.history,thumbs:snapshot.thumbs,badge:snapshot.badge}));
    check('Q11 选区框与四角手柄真实可见', snapshot.boxes === 1 && snapshot.handles === 4, `${snapshot.boxes}/${snapshot.handles}`);
    check('Q06 有效选区后可预览且文本框启用', snapshot.runDisabled === false && snapshot.textareaDisabled === false);
    const thumbPixels = await evalJs("(() => { const c=document.querySelector('.psd-region-thumb-canvas'); if(!c) return 0; const d=c.getContext('2d').getImageData(0,0,c.width,c.height).data; let n=0; for(let i=3;i<d.length;i+=4) if(d[i]>10)n++; return n; })()");
    check('Q11 缩略图由本地画布实际绘制', thumbPixels > 50, thumbPixels);
    const initialAlign = await rectsAligned();
    geometryErrors.afterRefit = initialAlign.error;
    check('Q04 选区工具区增高后图片重新适配且框仍对齐', initialAlign.ok && !initialAlign.noRegion && initialAlign.error <= 0.75, JSON.stringify(initialAlign));
    const emptyCompose = await evalJs("window.PsdRegions.composePrompt({state: window.__P4Prototype.controller.getState()})");
    check('Q03/Q15 浏览器初始选区的空描述只含 A 组位置引导', emptyCompose.prompt.includes('横向 12.5%–27.5%、纵向 22%–42%') && emptyCompose.prompt.includes('区域中心的完整主体为1个透明图层') === false && emptyCompose.prompt.includes('完整主体为一个透明图层'), emptyCompose.prompt.slice(0, 90));
    await screenshot('p4-02-selected.png');

    // ---------- 输入描述、移动与四角缩放 ----------
    const desc = '只提取左侧主体，保留边缘和原位。';
    await evalJs("document.getElementById('psdCreateRegionPrompt').focus()");
    await cdp.send('Input.insertText', { text: desc });
    await sleep(100);
    snapshot = await evalJs(`(() => { const s=window.__P4Prototype.controller.getState(); return {desc:s.regions[0].description, value:document.getElementById('psdCreateRegionPrompt').value, dot:document.querySelectorAll('.psd-region-thumb-dot').length, counter:document.getElementById('psdCreateRegionCounter').textContent}; })()`);
    check('Q09 输入描述写入区域草稿并有已填写标记', snapshot.desc === desc && snapshot.value === desc && snapshot.dot === 1, JSON.stringify(snapshot));
    // 输入说明后工具区增高，图片已由 ResizeObserver 重新适配；以当前 DOM 矩形换算鼠标位置。
    info = await imageInfo();
    const center = srcPoint(info, 320, 320);
    const movedTo = srcPoint(info, 350, 340);
    await drag(center, movedTo, 8);
    snapshot = await evalJs("(() => { const s=window.__P4Prototype.controller.getState(); return {rect:s.regions[0].rect, desc:s.regions[0].description, history:s.history.length}; })()");
    check('Q05 拖动选区整体移动且保留宽高和描述', rectsNear(snapshot.rect, [230, 240, 470, 440], 1.1) && near(snapshot.rect[2]-snapshot.rect[0], 240, 1.1) && near(snapshot.rect[3]-snapshot.rect[1], 200, 1.1) && snapshot.desc === desc && snapshot.history === 2, JSON.stringify(snapshot));
    let boxNow = await rectsAligned();
    geometryErrors.afterMove = boxNow.error;
    check('Q04 移动后覆盖层与原图位置一致', boxNow.ok && boxNow.error <= 0.75, JSON.stringify(boxNow));
    const se = { x: boxNow.box.x + boxNow.box.w, y: boxNow.box.y + boxNow.box.h };
    const seTarget = srcPoint(info, 500, 470);
    await drag(se, seTarget, 8);
    snapshot = await evalJs("(() => { const s=window.__P4Prototype.controller.getState(); return {rect:s.regions[0].rect, desc:s.regions[0].description, history:s.history.length}; })()");
    check('Q05 拖动右下控制点调整选区', rectsNear(snapshot.rect, [230, 240, 500, 470], 1.4) && snapshot.desc === desc && snapshot.history === 3, JSON.stringify(snapshot));
    boxNow = await rectsAligned();
    geometryErrors.afterResize = boxNow.error;
    check('Q04 缩放选区后覆盖层仍对齐', boxNow.ok && boxNow.error <= 0.75, JSON.stringify(boxNow));

    // ---------- 滚轮缩放、中键平移、双击复位 ----------
    const stageCenter = await evalJs("(() => { const r=document.getElementById('psdCreateStage').getBoundingClientRect(); return {x:r.left+r.width/2,y:r.top+r.height/2}; })()");
    const beforeZoom = await evalJs('window.__P4Prototype.controller.getViewState()');
    await mouse('mouseWheel', stageCenter.x, stageCenter.y, { deltaX: 0, deltaY: -120 });
    await sleep(100);
    const afterZoom = await evalJs('window.__P4Prototype.controller.getViewState()');
    check('Q12 滚轮放大预览且选区按新倍率重投影', afterZoom.scale > beforeZoom.scale * 1.1, `${beforeZoom.scale} -> ${afterZoom.scale}`);
    boxNow = await rectsAligned();
    geometryErrors.afterZoom = boxNow.error;
    check('Q04 缩放预览后覆盖层仍对齐', boxNow.ok && boxNow.error <= 0.75, JSON.stringify(boxNow));
    await screenshot('p4-03-moved-zoomed.png');
    const beforePan = await evalJs('window.__P4Prototype.controller.getViewState()');
    await drag(stageCenter, { x: stageCenter.x + 32, y: stageCenter.y - 18 }, 6, 'middle');
    const afterPan = await evalJs('window.__P4Prototype.controller.getViewState()');
    check('Q12 中键拖动平移且不改选区几何', near(afterPan.x - beforePan.x, 32, 1.5) && near(afterPan.y - beforePan.y, -18, 1.5) && await evalJs('window.__P4Prototype.controller.getState().regions[0].rect[2] === 500 || Math.abs(window.__P4Prototype.controller.getState().regions[0].rect[2]-500)<1.5'), JSON.stringify({beforePan,afterPan}));
    boxNow = await rectsAligned();
    geometryErrors.afterPan = boxNow.error;
    check('Q04 平移后覆盖层仍对齐', boxNow.ok && boxNow.error <= 0.75, JSON.stringify(boxNow));
    const blankPoint = { x: stageCenter.x - 80, y: stageCenter.y + 120 };
    await mouse('mouseMoved', blankPoint.x, blankPoint.y, { button: 'none', buttons: 0 });
    await mouse('mousePressed', blankPoint.x, blankPoint.y, { button: 'left', buttons: 1, clickCount: 2 });
    await mouse('mouseReleased', blankPoint.x, blankPoint.y, { button: 'left', buttons: 0, clickCount: 2 });
    await sleep(120);
    const afterReset = await evalJs('window.__P4Prototype.controller.getViewState()');
    check('Q12 双击空白复位预览适配比例', near(afterReset.zoomRatio, 1, 1e-3) && near(afterReset.scale, afterReset.fit, 1e-4), JSON.stringify(afterReset));
    boxNow = await rectsAligned();
    geometryErrors.afterReset = boxNow.error;
    check('Q04 双击复位后覆盖层仍对齐', boxNow.ok && boxNow.error <= 0.75, JSON.stringify(boxNow));

    // ---------- 本地预览、模式草稿隔离 ----------
    const beforePreview = await evalJs('window.__P4Prototype.controller.getState().regions[0].rect');
    await clickElement('#psdCreateRun');
    const preview = await evalJs("({last:window.__P4Prototype.controller.getLastPreview(), detailsOpen:document.getElementById('psdCreateRegionPreviewDetails').open, previewText:document.getElementById('psdCreateRegionPreviewText').textContent, status:document.getElementById('protoStatus').textContent})");
    check('Q15/Q16 只有一条最终说明，包含位置与用户描述', preview.last?.ok && preview.last.prompt.includes('仅选择横向') && preview.last.prompt.includes(desc) && preview.last.prompt.endsWith(desc) && preview.detailsOpen && preview.previewText === preview.last.prompt, JSON.stringify(preview).slice(0, 260));
    check('P4-A 本地预览状态明确且无网络请求', preview.status.includes('未发送') && (await evalJs('window.__P4Prototype.networkCalls().length')) === 0, await evalJs('window.__P4Prototype.networkCalls().length'));

    const savedRegion = await evalJs("(() => { const r=window.__P4Prototype.controller.getState().regions[0]; return {rect:r.rect.slice(), desc:r.description}; })()");
    await evalJs("document.getElementById('psdCreateModeDescribe').click()");
    await evalJs("document.getElementById('psdCreatePrompt').focus()");
    await cdp.send('Input.insertText', { text: '普通按描述草稿' });
    await evalJs("document.getElementById('psdCreateModeSmart').click()");
    let modeState = await evalJs("({smart:document.getElementById('psdCreateModeSmart').getAttribute('aria-pressed'), promptHidden:document.getElementById('psdCreatePromptField').hidden, regionHidden:document.getElementById('psdCreateRegionPanel').hidden, ordinary:document.getElementById('psdCreatePrompt').value, desc:window.__P4Prototype.controller.getState().regions[0].description, rect:window.__P4Prototype.controller.getState().regions[0].rect})");
    check('Q09 切换模式保留各自草稿且隐藏区域交互', modeState.smart === 'true' && modeState.promptHidden === true && modeState.regionHidden === true && modeState.ordinary === '普通按描述草稿' && modeState.desc === savedRegion.desc && rectsNear(modeState.rect, savedRegion.rect, 1e-6), JSON.stringify(modeState));
    await evalJs("document.getElementById('psdCreateModeRegion').click()");
    modeState = await evalJs("({region:document.getElementById('psdCreateModeRegion').getAttribute('aria-pressed'), promptHidden:document.getElementById('psdCreatePromptField').hidden, regionHidden:document.getElementById('psdCreateRegionPanel').hidden, value:document.getElementById('psdCreateRegionPrompt').value, ordinary:document.getElementById('psdCreatePrompt').value})");
    check('Q09 切回框选模式恢复区域草稿与普通描述', modeState.region === 'true' && modeState.promptHidden === true && modeState.regionHidden === false && modeState.value === savedRegion.desc && modeState.ordinary === '普通按描述草稿', JSON.stringify(modeState));

    // ---------- Q07 重画取消 / 成功，Q08 撤销 ----------
    await clickElement('#psdCreateRegionRedraw');
    let redrawState = await evalJs("({armed:window.__P4Prototype.controller.getState().redrawArmed, disabled:document.getElementById('psdCreateRun').disabled, rect:window.__P4Prototype.controller.getState().regions[0].rect, hist:window.__P4Prototype.controller.getState().history.length})");
    check('Q07 点击重画进入重画态且禁用预览', redrawState.armed === true && redrawState.disabled === true && redrawState.hist === 3, JSON.stringify(redrawState));
    await evalJs("document.getElementById('psdCreateStage').focus()");
    await key('Escape', 'Escape', 27);
    redrawState = await evalJs("({armed:window.__P4Prototype.controller.getState().redrawArmed, rect:window.__P4Prototype.controller.getState().regions[0].rect, desc:window.__P4Prototype.controller.getState().regions[0].description, hist:window.__P4Prototype.controller.getState().history.length, disabled:document.getElementById('psdCreateRun').disabled, modalOpen:document.getElementById('psdCreateModal').classList.contains('open')})");
    check('Q07/Q14 Esc 先取消重画并保留旧框、描述和历史', redrawState.armed === false && rectsNear(redrawState.rect, savedRegion.rect, 1.1) && redrawState.desc === desc && redrawState.hist === 3 && redrawState.disabled === false && redrawState.modalOpen === true, JSON.stringify(redrawState));
    await clickElement('#psdCreateRegionRedraw');
    info = await imageInfo();
    await drag(srcPoint(info, 650, 480), srcPoint(info, 980, 760), 8);
    const redrawn = await evalJs("(() => { const s=window.__P4Prototype.controller.getState(); return {id:s.regions[0].id, ordinal:s.regions[0].ordinal, rect:s.regions[0].rect, desc:s.regions[0].description, hist:s.history.length}; })()");
    check('Q07 重画成功沿用编号与描述并增加一步历史', redrawn.id === 'region-1' && redrawn.ordinal === 1 && rectsNear(redrawn.rect, [650, 480, 980, 760], 1.5) && redrawn.desc === desc && redrawn.hist === 4, JSON.stringify(redrawn));
    await evalJs("document.getElementById('psdCreateStage').focus()");
    await key('z', 'KeyZ', 90, 2);
    const undone = await evalJs("(() => { const s=window.__P4Prototype.controller.getState(); return {rect:s.regions[0].rect, desc:s.regions[0].description, hist:s.history.length}; })()");
    check('Q08/Q14 Ctrl+Z 只撤销几何并保留后写描述', rectsNear(undone.rect, savedRegion.rect, 1.1) && undone.desc === desc && undone.hist === 3 && (await evalJs('window.__P4Prototype.networkCalls().length')) === 0, JSON.stringify(undone));

    // ---------- Q14 文本编辑不误触发 / 合成事件 / 输出设置 Esc 层级 ----------
    await evalJs("document.getElementById('psdCreateRegionPrompt').focus()");
    const beforeTextUndo = await evalJs('window.__P4Prototype.controller.getState().history.length');
    await cdp.send('Input.insertText', { text: '尾巴' });
    await sleep(80);
    await key('z', 'KeyZ', 90, 2);
    const afterTextUndo = await evalJs("({hist:window.__P4Prototype.controller.getState().history.length, rect:window.__P4Prototype.controller.getState().regions[0].rect, value:document.getElementById('psdCreateRegionPrompt').value, desc:window.__P4Prototype.controller.getState().regions[0].description})");
    check('Q08/Q14 文本框内 Ctrl+Z 不撤销选区几何', afterTextUndo.hist === beforeTextUndo && rectsNear(afterTextUndo.rect, savedRegion.rect, 1.1), JSON.stringify(afterTextUndo));
    check('Q14 文本框内 Ctrl+Z 交给原生文本撤销', !afterTextUndo.value.endsWith('尾巴') && afterTextUndo.desc === afterTextUndo.value, JSON.stringify({value:afterTextUndo.value, desc:afterTextUndo.desc}));
    await evalJs("document.getElementById('psdCreateRegionPrompt').focus()");
    const composingResult = await evalJs("(() => { const e = new KeyboardEvent('keydown', {key:'Escape', code:'Escape', isComposing:true, bubbles:true, cancelable:true}); document.getElementById('psdCreateRegionPrompt').dispatchEvent(e); return {modalOpen:document.getElementById('psdCreateModal').classList.contains('open'), prevented:e.defaultPrevented}; })()");
    check('Q14 输入法合成期间 Esc 不关闭弹窗', composingResult.modalOpen === true && composingResult.prevented === false, JSON.stringify(composingResult));
    await clickElement('#psdCreateSettingsToggle');
    check('Q27 输出设置在原型中打开', await evalJs("!document.getElementById('psdCreateSettingsPopover').hidden && document.getElementById('psdCreateSettingsToggle').getAttribute('aria-expanded')==='true'"));
    const settingsHit = await evalJs("(() => { const p=document.getElementById('psdCreateSettingsPopover'); const r=p.getBoundingClientRect(); const top=document.elementFromPoint(r.left+r.width/2, r.top+Math.min(20,r.height/2)); return {inPopover:!!top && p.contains(top), rect:{x:r.left,y:r.top,right:r.right,bottom:r.bottom}}; })()");
    check('Q12/Q27 设置层位于画布覆盖层之上且可命中', settingsHit.inPopover === true, JSON.stringify(settingsHit));
    await evalJs("document.getElementById('psdCreateSettingsToggle').focus()");
    await key('Escape', 'Escape', 27);
    let escState = await evalJs("({open:document.getElementById('psdCreateModal').classList.contains('open'), settingsHidden:document.getElementById('psdCreateSettingsPopover').hidden})");
    check('Q14 第一次 Esc 收起输出设置，弹窗保持打开', escState.open === true && escState.settingsHidden === true, JSON.stringify(escState));
    // 空撤销栈不穿透：清空后 Ctrl+Z 恢复，再 Ctrl+Z 无效果且不关弹窗
    await clickElement('#psdCreateRegionClear');
    // 编号＝现存顺序：清空后下一号回到 ①。
    check('Q08 清空按钮移除选区且下一编号回到①', await evalJs("(() => { const s=window.__P4Prototype.controller.getState(); return s.regions.length===0 && s.nextOrdinal===1 && document.querySelectorAll('.psd-region-box').length===0; })()"));
    await evalJs("document.getElementById('psdCreateStage').focus()");
    await key('z', 'KeyZ', 90, 2);
    check('Q08 清空后 Ctrl+Z 恢复原选区与描述', await evalJs("(() => { const s=window.__P4Prototype.controller.getState(); return s.regions.length===1 && s.regions[0].description.includes('只提取左侧主体') && Math.abs(s.regions[0].rect[0]-230)<1.5; })()"));

    // ---------- Q13 捕获丢失/pointercancel/多次开关 ----------
    info = await imageInfo();
    await mouse('mouseMoved', srcPoint(info, 700, 520).x, srcPoint(info, 700, 520).y, { button: 'none', buttons: 0 });
    await mouse('mousePressed', srcPoint(info, 700, 520).x, srcPoint(info, 700, 520).y, { button: 'left', buttons: 1, clickCount: 1 });
    await mouse('mouseMoved', srcPoint(info, 820, 620).x, srcPoint(info, 820, 620).y, { button: 'left', buttons: 1 });
    await sleep(60);
    const during = await evalJs("({gesture:!!window.__P4Prototype.controller.getState().gesture, disabled:document.getElementById('psdCreateRun').disabled})");
    check('Q13/P4-A 拖动中禁用预览', during.gesture === true && during.disabled === true, JSON.stringify(during));
    await evalJs("(() => { const st=document.getElementById('psdCreateStage'); st.dispatchEvent(new PointerEvent('pointercancel',{pointerId:1,bubbles:true,cancelable:true})); })()");
    await sleep(100);
    const afterCancel = await evalJs("(() => { const s=window.__P4Prototype.controller.getState(); return {gesture:!!s.gesture, regions:s.regions.length, rect:s.regions[0]?.rect, hist:s.history.length}; })()");
    check('Q13 pointercancel 取消未完成手势且保留旧框', afterCancel.gesture === false && afterCancel.regions === 1 && rectsNear(afterCancel.rect, savedRegion.rect, 1.5) && afterCancel.hist === 3, JSON.stringify(afterCancel));
    await mouse('mouseReleased', srcPoint(info, 820, 620).x, srcPoint(info, 820, 620).y, { button: 'left', buttons: 0, clickCount: 1 });
    // 多次模式切换后仍只有一份行为：切 10 次后画框仍只新增一个历史
    for (let i = 0; i < 5; i += 1) {
      await evalJs("document.getElementById('psdCreateModeSmart').click(); document.getElementById('psdCreateModeRegion').click();");
    }
    info = await imageInfo();
    const histBefore = await evalJs('window.__P4Prototype.controller.getState().history.length');
    await drag(srcPoint(info, 250, 260), srcPoint(info, 500, 460), 8);
    const afterMany = await evalJs("({hist:window.__P4Prototype.controller.getState().history.length, regions:window.__P4Prototype.controller.getState().regions.length})");
    check('Q13 反复切换模式后无重复监听或重复入栈', afterMany.regions === 1 && afterMany.hist === histBefore + 1, JSON.stringify(afterMany));

    // ---------- Q10 关闭、焦点返回、重新打开清空 ----------
    await evalJs("document.getElementById('psdCreateClose').click()");
    await sleep(100);
    const closed = await evalJs("({open:document.getElementById('psdCreateModal').classList.contains('open'), state:window.__P4Prototype.controller.getState(), focused:document.activeElement.id, launchHidden:document.getElementById('protoLaunch').hidden})");
    check('Q10 关闭后清空会话并返回原入口焦点', closed.open === false && closed.state === null && closed.focused === 'protoLaunch' && closed.launchHidden === false, JSON.stringify(closed));
    await evalJs("document.getElementById('protoLaunch').click()");
    await waitFor('!!window.__P4Prototype.controller.getState() && document.getElementById("psdCreateModal").classList.contains("open")');
    await sleep(160);
    const reopened = await evalJs("(() => { const s=window.__P4Prototype.controller.getState(); return {regions:s.regions.length, next:s.nextOrdinal, hist:s.history.length, text:document.getElementById('psdCreateRegionPrompt').value, thumbs:document.querySelectorAll('.psd-region-thumb').length, net:window.__P4Prototype.networkCalls().length}; })()");
    check('Q10 重新打开是新会话，无旧选区/文本/缩略图，无网络请求', reopened.regions === 0 && reopened.next === 1 && reopened.hist === 0 && reopened.text === '' && reopened.thumbs === 0 && reopened.net === 0, JSON.stringify(reopened));

    // ---------- Q17 设置中的最大张数 + 清单校验 ----------
    info = await imageInfo();
    await drag(srcPoint(info, 200, 220), srcPoint(info, 680, 620), 8);
    await evalJs("document.getElementById('psdCreateRegionPrompt').focus()");
    await cdp.send('Input.insertText', { text: '鲤鱼\nK\n仙鹤\n福娃' });
    await sleep(80);
    await clickElement('#psdCreateRegionListMode');
    await evalJs("document.getElementById('psdCreateSettingsToggle').click()");
    // use DOM real select by setting value and event for headless reliability, then check UI state and run disabled
    await evalJs("(() => { const m=document.getElementById('psdCreateMaxImagesMode'); m.value='custom'; m.dispatchEvent(new Event('change',{bubbles:true})); const i=document.getElementById('psdCreateMaxImagesInput'); i.value='4'; i.dispatchEvent(new Event('input',{bubbles:true})); })()");
    await sleep(100);
    let limitState = await evalJs("({disabled:document.getElementById('psdCreateRun').disabled, warning:document.getElementById('psdCreateRegionWarning').textContent, counter:document.getElementById('psdCreateRegionCounter').textContent, preview:window.__P4Prototype.controller.getLastPreview()})");
    check('Q17 清单4目标+上限4张被阻止并给出建议张数', limitState.disabled === true && limitState.warning.includes('至少需要 5') && limitState.counter.endsWith('/ 2000'), JSON.stringify(limitState));
    await evalJs("(() => { const i=document.getElementById('psdCreateMaxImagesInput'); i.value='5'; i.dispatchEvent(new Event('input',{bubbles:true})); })()");
    await sleep(100);
    limitState = await evalJs("({disabled:document.getElementById('psdCreateRun').disabled, warning:document.getElementById('psdCreateRegionWarning').textContent})");
    check('Q17 改为上限5张后恢复可预览', limitState.disabled === false, JSON.stringify(limitState));
    await clickElement('#psdCreateRun');
    const listPreview = await evalJs("({last:window.__P4Prototype.controller.getLastPreview(), text:document.getElementById('psdCreateRegionPreviewText').textContent})");
    check('Q15 清单自由输入保存换行并合成四条目标说明', listPreview.last?.ok && listPreview.last.requiredTargets === 4 && listPreview.text.includes('将鲤鱼、K、仙鹤、福娃分别拆为4个独立透明图层'), listPreview.text.slice(0,120));
    // 关闭设置，准备窄屏英文
    await evalJs("document.getElementById('psdCreateSettingsToggle').click()");

    // ---------- Q26/Q27/Q28 窄屏英文（深色） ----------
    await viewport(390, 844);
    await navigate('?lang=en&theme=dark');
    info = await imageInfo();
    await drag(srcPoint(info, 200, 220), srcPoint(info, 440, 420), 8);
    await waitFor('window.__P4Prototype.controller.getState().regions.length === 1');
    await evalJs("document.getElementById('psdCreateRegionPrompt').focus()");
    await cdp.send('Input.insertText', { text: 'Only the left fish' });
    await sleep(120);
    const narrow = await evalJs(`(() => {
      const modal=document.getElementById('psdCreateModal').getBoundingClientRect();
      const toolbar=document.querySelector('.psd-create-toolbar').getBoundingClientRect();
      const run=document.getElementById('psdCreateRun').getBoundingClientRect();
      const modeButtons=[...document.querySelectorAll('#psdCreateModeBar button')].map(b=>({id:b.id,rect:(()=>{const r=b.getBoundingClientRect();return {left:r.left,right:r.right,top:r.top,bottom:r.bottom,width:r.width};})(),visible:!!(b.offsetWidth||b.offsetHeight||b.getClientRects().length)}));
      const stage=document.getElementById('psdCreateStage').getBoundingClientRect();
      const details=document.getElementById('psdCreateRegionPreviewDetails').getBoundingClientRect();
      const panel=document.getElementById('psdCreateRegionPanel').getBoundingClientRect();
      const header=document.querySelector('#psdCreateModal .psd-head').getBoundingClientRect();
      const status=document.getElementById('protoStatus').getBoundingClientRect();
      const outer=document.querySelector('#psdCreateModal .psd-create-panel').getBoundingClientRect();
      const body=document.querySelector('#psdCreateModal .psd-create-body').getBoundingClientRect();
      const toolbarEl=document.querySelector('#psdCreateModal .psd-create-toolbar');
      const summary=document.querySelector('#psdCreateRegionPreviewDetails summary').getBoundingClientRect();
      const summaryTop=document.elementFromPoint(summary.left+10, summary.top+summary.height/2);
      return {scrollWidth:document.documentElement.scrollWidth,innerWidth:window.innerWidth,modal:{left:modal.left,top:modal.top,right:modal.right,bottom:modal.bottom},toolbar:{left:toolbar.left,right:toolbar.right,top:toolbar.top,bottom:toolbar.bottom,scrollHeight:toolbarEl.scrollHeight,clientHeight:toolbarEl.clientHeight},run:{left:run.left,right:run.right,top:run.top,bottom:run.bottom},modeButtons,stage:{top:stage.top,bottom:stage.bottom},lang:window.StudioI18n.lang(),placeholder:document.getElementById('psdCreateRegionPrompt').placeholder, details:{top:details.top,bottom:details.bottom}, panel:{top:panel.top,bottom:panel.bottom}, header:{top:header.top,bottom:header.bottom}, status:{top:status.top,bottom:status.bottom}, outer:{top:outer.top,bottom:outer.bottom,height:outer.height}, body:{top:body.top,bottom:body.bottom,height:body.height,scrollHeight:document.querySelector('#psdCreateModal .psd-create-body').scrollHeight}, summary:{top:summary.top,bottom:summary.bottom,hit:!!summaryTop&&document.getElementById('psdCreateRegionPreviewDetails').contains(summaryTop)}};
    })()`);
    check('Q27 390px 英文无页面横向滚动', narrow.scrollWidth <= narrow.innerWidth && narrow.modal.left >= 0 && narrow.modal.right <= narrow.innerWidth && narrow.modal.bottom <= 844, JSON.stringify({scrollWidth:narrow.scrollWidth,innerWidth:narrow.innerWidth,modal:narrow.modal}));
    check('Q26/Q27 窄屏三个模式与主按钮均在可视范围内', narrow.modeButtons.every(b=>b.visible && b.rect.left >= narrow.modal.left - 0.5 && b.rect.right <= narrow.modal.right + 0.5 && b.rect.bottom <= 844) && narrow.run.right <= narrow.modal.right + 1 && narrow.run.left >= narrow.modal.left - 1 && narrow.run.bottom <= narrow.modal.bottom + 1, JSON.stringify({modes:narrow.modeButtons,run:narrow.run,modal:narrow.modal}));
    console.log('NARROW_METRICS ' + JSON.stringify({modal:narrow.modal,outer:narrow.outer,body:narrow.body,toolbar:narrow.toolbar,stage:narrow.stage,panel:narrow.panel,details:narrow.details,summary:narrow.summary,header:narrow.header,status:narrow.status}));
    check('Q27 窄屏标题区不被原型工具栏遮挡且面板底部内容可见', narrow.header.top >= narrow.status.bottom + 4 && narrow.details.bottom <= narrow.outer.bottom + 1 && narrow.panel.bottom <= narrow.outer.bottom + 1 && narrow.summary.hit === true, JSON.stringify({header:narrow.header,status:narrow.status,details:narrow.details,panel:narrow.panel,outer:narrow.outer,summary:narrow.summary}));
    check('Q26 窄屏英文词条生效', narrow.lang === 'en' && narrow.placeholder.includes('Optional'), JSON.stringify({lang:narrow.lang,placeholder:narrow.placeholder}));
    await clickElement('#psdCreateSettingsToggle');
    const narrowPopover = await evalJs("(() => { const p=document.getElementById('psdCreateSettingsPopover'); const r=p.getBoundingClientRect(); const hit=document.elementFromPoint(r.left+r.width/2, r.top+10); return {hidden:p.hidden,rect:{left:r.left,top:r.top,right:r.right,bottom:r.bottom},inView:r.left>=0&&r.top>=0&&r.right<=390&&r.bottom<=844,hitInside:!!hit&&p.contains(hit)}; })()");
    check('Q27 窄屏输出设置向上展开在视口内、未被裁切且可点击', !narrowPopover.hidden && narrowPopover.inView && narrowPopover.hitInside, JSON.stringify(narrowPopover));
    await evalJs("document.getElementById('psdCreateSettingsToggle').click()");
    await screenshot('p4-04-mobile-en.png');
    check('P4-A 全程交互未发生任何网络请求', (await evalJs('window.__P4Prototype.networkCalls().length')) === 0, await evalJs('window.__P4Prototype.networkCalls().length'));

    // ---------- Q27 320px 更窄视口 ----------
    await viewport(320, 844);
    await navigate('?lang=en&theme=dark');
    info = await imageInfo();
    await drag(srcPoint(info, 200, 220), srcPoint(info, 440, 420), 8);
    await waitFor('window.__P4Prototype.controller.getState().regions.length === 1');
    await evalJs("document.getElementById('psdCreateRegionPrompt').focus()");
    await cdp.send('Input.insertText', { text: 'Left fish only' });
    await sleep(100);
    const tiny = await evalJs(`(() => {
      const outer=document.querySelector('#psdCreateModal .psd-create-panel').getBoundingClientRect();
      const toolbarEl=document.querySelector('#psdCreateModal .psd-create-toolbar');
      const bodyEl=document.querySelector('#psdCreateModal .psd-create-body');
      const tb=toolbarEl.getBoundingClientRect();
      const run=document.getElementById('psdCreateRun').getBoundingClientRect();
      const modes=[...document.querySelectorAll('#psdCreateModeBar button')].map(b=>{const r=b.getBoundingClientRect();return {id:b.id,left:r.left,right:r.right,top:r.top,bottom:r.bottom};});
      return {scrollWidth:document.documentElement.scrollWidth,innerWidth:window.innerWidth,outer:{left:outer.left,right:outer.right,top:outer.top,bottom:outer.bottom},toolbar:{left:tb.left,right:tb.right,top:tb.top,bottom:tb.bottom,clientWidth:toolbarEl.clientWidth,scrollWidth:toolbarEl.scrollWidth},body:{clientHeight:bodyEl.clientHeight,scrollHeight:bodyEl.scrollHeight,overflow:getComputedStyle(bodyEl).overflowY},run:{left:run.left,right:run.right,bottom:run.bottom},modes,summary:(()=>{const s=document.querySelector('#psdCreateRegionPreviewDetails summary').getBoundingClientRect();return {top:s.top,bottom:s.bottom};})()};
    })()`);
    check('Q27 320px 更窄视口无横向溢出且主按钮/模式按钮可达', tiny.scrollWidth <= tiny.innerWidth && tiny.outer.left >= 0 && tiny.outer.right <= tiny.innerWidth && tiny.toolbar.scrollWidth <= tiny.toolbar.clientWidth + 1 && tiny.modes.every(b=>b.left >= tiny.outer.left - 0.5 && b.right <= tiny.outer.right + 0.5) && tiny.run.right <= tiny.outer.right + 0.5, JSON.stringify(tiny));
    check('Q27 320px 底部可内部滚动到可点击区域', ['auto','scroll'].includes(tiny.body.overflow) && tiny.outer.bottom <= 844, JSON.stringify({overflow:tiny.body.overflow,client:tiny.body.clientHeight,scroll:tiny.body.scrollHeight,bottom:tiny.outer.bottom}));
    await screenshot('p4-06-320-en.png');

    // ---------- 1024×768 浅色主题截图 ----------
    await viewport(1024, 768);
    await navigate('?lang=zh&theme=light');
    info = await imageInfo();
    await drag(srcPoint(info, 200, 220), srcPoint(info, 440, 420), 8);
    await evalJs("document.getElementById('psdCreateRegionPrompt').focus()");
    await cdp.send('Input.insertText', { text: '只提取左侧主体' });
    await sleep(100);
    await screenshot('p4-05-light-1024.png');
    const lightLayout = await evalJs("(() => { const m=document.getElementById('psdCreateModal').getBoundingClientRect(); const t=document.querySelector('.psd-toolbar-row').getBoundingClientRect(); const m1=document.getElementById('psdCreateModeBar').getBoundingClientRect(); const right=document.querySelector('.psd-toolbar-right').getBoundingClientRect(); return {dark:document.documentElement.classList.contains('theme-dark'), modal:{left:m.left,right:m.right}, toolbar:{left:t.left,right:t.right,top:t.top,bottom:t.bottom}, singleRow: Math.abs(m1.top - right.top) < 12 && m1.right <= right.left + 1, scrollWidth:document.documentElement.scrollWidth}; })()");
    check('Q26 1024 浅色桌面工具区保持单排不溢出', lightLayout.dark === false && lightLayout.singleRow && lightLayout.scrollWidth <= 1024 && lightLayout.modal.left >= 0 && lightLayout.modal.right <= 1024, JSON.stringify(lightLayout));

    // ---------- Q26 英文桌面：单行与主按钮完整可见 ----------
    await viewport(1440, 900);
    await navigate('?lang=en&theme=dark');
    const enLayout = await evalJs("(() => { const bar=document.getElementById('psdCreateModeBar').getBoundingClientRect(); const right=document.querySelector('.psd-toolbar-right').getBoundingClientRect(); const row=document.querySelector('.psd-toolbar-row').getBoundingClientRect(); const runEl=document.getElementById('psdCreateRun'); const run=runEl.getBoundingClientRect(); const toolbar=document.querySelector('.psd-create-toolbar').getBoundingClientRect(); const p=document.getElementById('psdCreatePriceNote').getBoundingClientRect(); return {bar:{left:bar.left,right:bar.right,top:bar.top},right:{left:right.left,right:right.right,top:right.top},row:{left:row.left,right:row.right},price:{left:p.left,right:p.right},run:{left:run.left,right:run.right,top:run.top,bottom:run.bottom,text:runEl.textContent},toolbar:{left:toolbar.left,right:toolbar.right,top:toolbar.top,bottom:toolbar.bottom},singleRow:Math.abs(bar.top-right.top)<12,noOverlap:bar.right<=right.left+1,runInside:run.right<=toolbar.right+0.5&&run.right<=row.right+0.5&&run.bottom<=toolbar.bottom+0.5,scrollWidth:document.documentElement.scrollWidth,lang:window.StudioI18n.lang()}; })()");
    check('Q26 英文桌面 760px 工具栏单行、文字不相互挤压、主按钮完整可见', enLayout.lang === 'en' && enLayout.singleRow && enLayout.noOverlap && enLayout.runInside && enLayout.scrollWidth <= 1440 && enLayout.run.text.trim() === 'Preview', JSON.stringify(enLayout));
    await screenshot('p4-08-en-desktop.png');
    await evalJs("(() => { const run=document.getElementById('psdCreateRun'); const b=document.createElement('span'); b.id='p4FakePriceBadge'; b.className='rh-price-badge'; b.setAttribute('role','note'); b.textContent='≈$0.06~$0.10'; run.parentElement.insertBefore(b,run); })()");
    await sleep(80);
    const enWithBadge = await evalJs("(() => { const bar=document.getElementById('psdCreateModeBar').getBoundingClientRect(); const right=document.querySelector('.psd-toolbar-right').getBoundingClientRect(); const row=document.querySelector('.psd-toolbar-row').getBoundingClientRect(); const toolbar=document.querySelector('.psd-create-toolbar').getBoundingClientRect(); const run=document.getElementById('psdCreateRun').getBoundingClientRect(); const badge=document.getElementById('p4FakePriceBadge').getBoundingClientRect(); const price=getComputedStyle(document.getElementById('psdCreatePriceNote')).display; return {barRight:bar.right,rightLeft:right.left,rowRight:row.right,toolbarRight:toolbar.right,runLeft:run.left,runRight:run.right,runBottom:run.bottom,toolbarBottom:toolbar.bottom,badge:{left:badge.left,right:badge.right,width:badge.width,top:badge.top,bottom:badge.bottom},priceDisplay:price,singleRow:Math.abs(bar.top-right.top)<12,noOverlap:bar.right<=right.left+1,runInside:run.right<=toolbar.right+0.5&&run.right<=row.right+0.5&&run.bottom<=toolbar.bottom+0.5,badgeVisible:badge.width>0&&badge.left>=toolbar.left-0.5&&badge.right<=run.left+0.5&&badge.right<=toolbar.right+0.5&&Math.abs((badge.top+badge.bottom)/2-(run.top+run.bottom)/2)<2}; })()");
    check('Q26 英文桌面显示较长估价徽标时仍单行、费用不挤掉主按钮', enWithBadge.singleRow && enWithBadge.noOverlap && enWithBadge.runInside && enWithBadge.badgeVisible && enWithBadge.priceDisplay === 'none', JSON.stringify(enWithBadge));
    await evalJs("document.getElementById('p4FakePriceBadge').remove()");

    // ---------- Q26 1440×900 的 125% 浏览器缩放等效布局：1152×720 CSS 视口 ----------
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1152, height: 720, deviceScaleFactor: 1.25, mobile: false });
    viewportsTested.push('1152x720@1.25(1440x900@125%)');
    await navigate('?lang=zh&theme=dark');
    const zoomLayout = await evalJs("(() => { const m=document.querySelector('#psdCreateModal .psd-create-panel').getBoundingClientRect(); const t=document.querySelector('.psd-create-toolbar').getBoundingClientRect(); const m1=document.getElementById('psdCreateModeBar').getBoundingClientRect(); const right=document.querySelector('.psd-toolbar-right').getBoundingClientRect(); const run=document.getElementById('psdCreateRun').getBoundingClientRect(); return {innerWidth:window.innerWidth,dpr:window.devicePixelRatio,panel:{left:m.left,right:m.right,top:m.top,bottom:m.bottom},toolbar:{left:t.left,right:t.right},singleRow: Math.abs(m1.top - right.top) < 12 && m1.right <= right.left + 1,runInside: run.left >= m.left && run.right <= m.right && run.top >= t.top && run.bottom <= t.bottom,scrollWidth:document.documentElement.scrollWidth}; })()");
    check('Q26 125% 缩放等效视口下中文工具区单排、主按钮可见不溢出', zoomLayout.innerWidth === 1152 && zoomLayout.dpr === 1.25 && zoomLayout.singleRow && zoomLayout.runInside && zoomLayout.scrollWidth <= 1152 && zoomLayout.panel.top >= 0 && zoomLayout.panel.bottom <= 720, JSON.stringify(zoomLayout));
    await evalJs("(() => { const run=document.getElementById('psdCreateRun'); const b=document.createElement('span'); b.id='p4FakePriceBadgeZh'; b.className='rh-price-badge'; b.setAttribute('role','note'); b.textContent='≈¥0.06~¥0.10'; run.parentElement.insertBefore(b,run); })()");
    await sleep(80);
    const zhBadge = await evalJs("(() => { const bar=document.getElementById('psdCreateModeBar').getBoundingClientRect(); const right=document.querySelector('.psd-toolbar-right').getBoundingClientRect(); const row=document.querySelector('.psd-toolbar-row').getBoundingClientRect(); const toolbar=document.querySelector('.psd-create-toolbar').getBoundingClientRect(); const run=document.getElementById('psdCreateRun').getBoundingClientRect(); const badge=document.getElementById('p4FakePriceBadgeZh').getBoundingClientRect(); return {barRight:bar.right,rightLeft:right.left,rowRight:row.right,toolbarRight:toolbar.right,runRight:run.right,badge:{left:badge.left,right:badge.right,width:badge.width},singleRow:Math.abs(bar.top-right.top)<12,noOverlap:bar.right<=right.left+1,runInside:run.right<=toolbar.right+0.5&&run.right<=row.right+0.5,badgeVisible:badge.width>0&&badge.left>=toolbar.left-0.5&&badge.right<=run.left+0.5&&badge.right<=toolbar.right+0.5,priceDisplay:getComputedStyle(document.getElementById('psdCreatePriceNote')).display}; })()");
    check('Q26 中文 125% 缩放等效视口含估价徽标时仍单行不挤掉主按钮', zhBadge.singleRow && zhBadge.noOverlap && zhBadge.runInside && zhBadge.badgeVisible && zhBadge.priceDisplay === 'none', JSON.stringify(zhBadge));
    await evalJs("document.getElementById('p4FakePriceBadgeZh').remove()");
    await screenshot('p4-07-zoom125.png');

    // ---------- 额外边界：留白不建框、缩略图删除、来源重置、超长阻断、失焦/捕获丢失、坏图 ----------
    await viewport(1024, 768);
    await navigate('?lang=zh&theme=dark');
    const padPoint = await evalJs("(() => { const s=document.getElementById('psdCreateStage').getBoundingClientRect(); const i=document.getElementById('psdCreateImage').getBoundingClientRect(); return {x:s.left+10,y:s.top+s.height/2,imgLeft:i.left}; })()");
    check('Q11 测试留白位于图片左侧', padPoint.imgLeft > padPoint.x + 5, JSON.stringify(padPoint));
    await drag({ x: padPoint.x, y: padPoint.y }, { x: padPoint.x + 18, y: padPoint.y + 40 }, 4);
    check('Q11 在图片留白处拖动不创建选区', (await evalJs('window.__P4Prototype.controller.getState().regions.length')) === 0);
    info = await imageInfo();
    await drag(srcPoint(info, 200, 220), srcPoint(info, 440, 420), 8);
    await waitFor('window.__P4Prototype.controller.getState().regions.length === 1');
    await evalJs("document.getElementById('psdCreateRegionPrompt').focus()");
    await cdp.send('Input.insertText', { text: '缩略图删除测试' });
    await sleep(80);
    await evalJs("document.querySelector('.psd-region-thumb-select').click()");
    let thumbState = await evalJs("({active:window.__P4Prototype.controller.getState().activeId,gesture:!!window.__P4Prototype.controller.getState().gesture})");
    check('Q11 点击缩略图仅选中不产生手势', thumbState.active === 'region-1' && thumbState.gesture === false, JSON.stringify(thumbState));
    await evalJs("document.querySelector('.psd-region-thumb-remove').click()");
    let deleted = await evalJs("(() => { const s=window.__P4Prototype.controller.getState(); return {regions:s.regions.length, active:s.activeId, next:s.nextOrdinal, text:document.getElementById('psdCreateRegionPrompt').value, gesture:!!s.gesture}; })()");
    // 编号＝现存顺序：删空后下一号回到 ①（id 仍不复用）。
    check('Q08/Q11 缩略图删除按钮删掉当前选区且下一编号回到①', deleted.regions === 0 && deleted.active === null && deleted.next === 1 && deleted.text === '' && deleted.gesture === false, JSON.stringify(deleted));
    await evalJs("document.getElementById('psdCreateStage').focus()");
    await key('z', 'KeyZ', 90, 2);
    deleted = await evalJs("(() => { const s=window.__P4Prototype.controller.getState(); return {regions:s.regions.length, id:s.regions[0]?.id, ordinal:s.regions[0]?.ordinal, desc:s.regions[0]?.description}; })()");
    check('Q08 缩略图删除后可撤销并恢复原编号与描述', deleted.regions === 1 && deleted.id === 'region-1' && deleted.ordinal === 1 && deleted.desc === '缩略图删除测试', JSON.stringify(deleted));

    await evalJs("window.__P4Prototype.controller.loadSource(window.__P4Prototype.sampleUrl)");
    await waitFor("!!window.__P4Prototype.controller.getState() && window.__P4Prototype.controller.getState().regions.length === 0");
    await sleep(250);
    const sourceReset = await evalJs("(() => { const s=window.__P4Prototype.controller.getState(); return {regions:s.regions.length,next:s.nextOrdinal,thumb:document.querySelectorAll('.psd-region-thumb').length,textarea:document.getElementById('psdCreateRegionPrompt').value}; })()");
    check('Q10 更换图片回到全新选区状态', sourceReset.regions === 0 && sourceReset.next === 1 && sourceReset.thumb === 0 && sourceReset.textarea === '', JSON.stringify(sourceReset));
    info = await imageInfo();
    await drag(srcPoint(info, 200, 220), srcPoint(info, 440, 420), 8);
    await waitFor('window.__P4Prototype.controller.getState().regions.length === 1');
    const seeded = await evalJs("window.__P4Prototype.controller.getState().regions[0].rect");
    check('Q11 更换图片后的新画框为 R1', rectsNear(seeded, [200,220,440,420], 1.1), JSON.stringify(seeded));
    await evalJs("document.getElementById('psdCreateStage').focus()");
    await key('ArrowRight', 'ArrowRight', 39);
    await key('ArrowDown', 'ArrowDown', 40, 8);
    const nudged = await evalJs("(() => { const s=window.__P4Prototype.controller.getState(); return {rect:s.regions[0].rect, hist:s.history.length}; })()");
    check('Q05/Q14 方向键微移 1 像素、Shift 加速 10 像素', rectsNear(nudged.rect, [201,230,441,430], 1.1) && nudged.hist === 3, JSON.stringify(nudged));
    await key('z', 'KeyZ', 90, 2);
    await key('z', 'KeyZ', 90, 2);
    const nudgedBack = await evalJs("window.__P4Prototype.controller.getState().regions[0].rect");
    check('Q05/Q08 两次 Ctrl+Z 恢复方向键微移前的框', rectsNear(nudgedBack, [200,220,440,420], 1.1), JSON.stringify(nudgedBack));
    await evalJs("document.getElementById('psdCreateRegionPrompt').focus()");
    await cdp.send('Input.insertText', { text: '第一行' });
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, text: '\r', unmodifiedText: '\r' });
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
    await cdp.send('Input.insertText', { text: '第二行' });
    await sleep(100);
    const enterState = await evalJs("({value:document.getElementById('psdCreateRegionPrompt').value, open:document.getElementById('psdCreateModal').classList.contains('open'), hist:window.__P4Prototype.controller.getState().history.length, disabled:document.getElementById('psdCreateRun').disabled})");
    check('Q14 文本区回车换行不提交、不关弹窗且不改几何历史', enterState.open === true && enterState.value.includes('\n') && enterState.value.includes('第一行') && enterState.value.includes('第二行') && enterState.hist === 1 && enterState.disabled === false, JSON.stringify(enterState));
    await evalJs("(() => { const t=document.getElementById('psdCreateRegionPrompt'); t.value='键盘删除测试'; t.dispatchEvent(new Event('input',{bubbles:true})); document.getElementById('psdCreateStage').focus(); })()");
    await key('Delete', 'Delete', 46);
    const deletedByKey = await evalJs("(() => { const s=window.__P4Prototype.controller.getState(); return {regions:s.regions.length, active:s.activeId, hist:s.history.length, disabled:document.getElementById('psdCreateRun').disabled}; })()");
    check('Q08/Q14 非编辑区 Delete 删除当前选区并禁用预览', deletedByKey.regions === 0 && deletedByKey.active === null && deletedByKey.hist === 2 && deletedByKey.disabled === true, JSON.stringify(deletedByKey));
    await key('z', 'KeyZ', 90, 2);
    const undeleted = await evalJs("(() => { const s=window.__P4Prototype.controller.getState(); return {regions:s.regions.length, rect:s.regions[0]?.rect, desc:s.regions[0]?.description, disabled:document.getElementById('psdCreateRun').disabled}; })()");
    check('Q08/Q14 Delete 后可局部撤销并恢复描述', undeleted.regions === 1 && rectsNear(undeleted.rect, [200,220,440,420], 1.1) && undeleted.desc === '键盘删除测试' && undeleted.disabled === false, JSON.stringify(undeleted));
    await evalJs("(() => { const t=document.getElementById('psdCreateRegionPrompt'); t.focus(); t.value='x'.repeat(2000); t.dispatchEvent(new Event('input',{bubbles:true})); })()");
    await sleep(100);
    const overflow = await evalJs("({disabled:document.getElementById('psdCreateRun').disabled,warning:document.getElementById('psdCreateRegionWarning').textContent,over:document.getElementById('psdCreateRegionCounter').classList.contains('is-over'),length:window.__P4Prototype.controller.getState().regions[0].description.length,valueLength:document.getElementById('psdCreateRegionPrompt').value.length})");
    check('Q16/Q17 浏览器中超长文本不截断且禁用预览', overflow.disabled === true && overflow.over === true && overflow.warning.includes('超出') && overflow.length === 2000 && overflow.valueLength === 2000, JSON.stringify(overflow));
    await evalJs("(() => { const t=document.getElementById('psdCreateRegionPrompt'); t.value='缩短后有效'; t.dispatchEvent(new Event('input',{bubbles:true})); })()");
    await sleep(100);
    check('Q16 缩短后恢复可预览', await evalJs("document.getElementById('psdCreateRun').disabled === false") && (await evalJs("document.getElementById('psdCreateRegionCounter').textContent.endsWith('/ 2000')")));
    info = await imageInfo();
    const dragFrom = srcPoint(info, 320, 320);
    const dragTo = srcPoint(info, 350, 340);
    await mouse('mouseMoved', dragFrom.x, dragFrom.y, { button: 'none', buttons: 0 });
    await mouse('mousePressed', dragFrom.x, dragFrom.y, { button: 'left', buttons: 1, clickCount: 1 });
    await mouse('mouseMoved', dragTo.x, dragTo.y, { button: 'left', buttons: 1 });
    await sleep(70);
    await evalJs("window.dispatchEvent(new Event('blur'))");
    await sleep(100);
    const blurred = await evalJs("(() => { const s=window.__P4Prototype.controller.getState(); return {gesture:!!s.gesture, rect:s.regions[0].rect, hist:s.history.length}; })()");
    await mouse('mouseReleased', dragTo.x, dragTo.y, { button: 'left', buttons: 0, clickCount: 1 });
    check('Q13 窗口失焦取消拖动并保留旧框', blurred.gesture === false && rectsNear(blurred.rect, [200,220,440,420], 1.1) && blurred.hist === 1, JSON.stringify(blurred));
    await evalJs("window.__p4PointerId = null; document.getElementById('psdCreateStage').addEventListener('pointerdown', e => { window.__p4PointerId = e.pointerId; }, {once:true, capture:true});");
    await mouse('mouseMoved', dragFrom.x, dragFrom.y, { button: 'none', buttons: 0 });
    await mouse('mousePressed', dragFrom.x, dragFrom.y, { button: 'left', buttons: 1, clickCount: 1 });
    await mouse('mouseMoved', dragTo.x, dragTo.y, { button: 'left', buttons: 1 });
    await sleep(70);
    const lostResult = await evalJs("(() => { const pid=window.__p4PointerId; window.__P4Prototype.controller; const ev=new PointerEvent('lostpointercapture',{pointerId:pid,bubbles:true,cancelable:true}); document.getElementById('psdCreateStage').dispatchEvent(ev); return pid; })()");
    await sleep(100);
    const lostState = await evalJs("(() => { const s=window.__P4Prototype.controller.getState(); return {gesture:!!s.gesture, rect:s.regions[0].rect, hist:s.history.length}; })()");
    await mouse('mouseReleased', dragTo.x, dragTo.y, { button: 'left', buttons: 0, clickCount: 1 });
    check('Q13 捕获丢失取消未完成移动并保留旧框', lostState.gesture === false && rectsNear(lostState.rect, [200,220,440,420], 1.1) && lostState.hist === 1, JSON.stringify({pid:lostResult,...lostState}));
    await evalJs("window.__P4Prototype.controller.loadSource('data:image/png;base64,AAAA')");
    await waitFor("window.__P4Prototype.controller.getState() === null && document.getElementById('psdCreateRegionWarning').textContent.includes('图片尚未加载')");
    const badImage = await evalJs("({disabled:document.getElementById('psdCreateRun').disabled,warning:document.getElementById('psdCreateRegionWarning').textContent,thumbs:document.querySelectorAll('.psd-region-thumb').length})");
    check('Q06 坏图时禁用预览并显示可理解原因', badImage.disabled === true && badImage.warning.includes('暂时无法框选') && badImage.thumbs === 0, JSON.stringify(badImage));
    check('额外边界交互全程未发生网络请求', (await evalJs('window.__P4Prototype.networkCalls().length')) === 0, await evalJs('window.__P4Prototype.networkCalls().length'));

    // ---------- M7 多框：新开页面（上限 4）验证并存、切换、独立描述、冲突与合成 ----------
    await navigate('?lang=zh&theme=dark&maxRegions=4');
    await waitFor("window.__P4Prototype.controller.getState() && document.getElementById('psdCreateImage').naturalWidth === 1600");
    await evalJs('window.__P4Prototype.startTracking()');
    check('M7 多框上限按参数生效且初始无选区',
      await evalJs("window.__P4Prototype.controller.getState().maxRegions === 4 && window.__P4Prototype.controller.getState().regions.length === 0"));

    info = await imageInfo();
    await drag(srcPoint(info, 200, 220), srcPoint(info, 440, 420), 10);
    await waitFor("window.__P4Prototype.controller.getState().regions.length === 1");
    // 画第二个框：按下未移动时旧框不能被吞掉；拖动中草稿用下一号②，松手后才成为②。
    info = await imageInfo();
    const secondFrom = srcPoint(info, 900, 220);
    const secondTo = srcPoint(info, 1160, 420);
    await mouse('mouseMoved', secondFrom.x, secondFrom.y, { button: 'none', buttons: 0 });
    await mouse('mousePressed', secondFrom.x, secondFrom.y, { button: 'left', buttons: 1, clickCount: 1 });
    await sleep(70);
    const pressedOnly = await evalJs(`(() => {
      const s = window.__P4Prototype.controller.getState();
      return {gesture:!!s.gesture, n:s.regions.length, activeId:s.activeId,
        boxes:document.querySelectorAll('#psdCreateRegionLayer .psd-region-box').length,
        badges:[...document.querySelectorAll('#psdCreateRegionLayer .psd-region-badge')].map(b=>b.textContent)};
    })()`);
    check('新增草稿：刚按下时旧框仍在、不回落旧几何',
      pressedOnly.gesture === true && pressedOnly.n === 1 && pressedOnly.activeId === 'region-1'
      && pressedOnly.boxes === 1 && pressedOnly.badges.join(',') === '①',
      JSON.stringify(pressedOnly));
    await mouse('mouseMoved', secondTo.x, secondTo.y, { button: 'left', buttons: 1 });
    await sleep(80);
    const drafting = await evalJs(`(() => {
      const s = window.__P4Prototype.controller.getState();
      return {gesture:!!s.gesture, n:s.regions.length,
        boxes:document.querySelectorAll('#psdCreateRegionLayer .psd-region-box').length,
        badges:[...document.querySelectorAll('#psdCreateRegionLayer .psd-region-badge')].map(b=>b.textContent)};
    })()`);
    check('新增草稿：旧框继续渲染、草稿用下一号②',
      drafting.gesture === true && drafting.n === 1 && drafting.boxes === 2
      && drafting.badges.includes('①') && drafting.badges.includes('②'),
      JSON.stringify(drafting));
    await mouse('mouseReleased', secondTo.x, secondTo.y, { button: 'left', buttons: 0, clickCount: 1 });
    await waitFor("window.__P4Prototype.controller.getState().regions.length === 2");

    let multi = await evalJs(`(() => {
      const s = window.__P4Prototype.controller.getState();
      return {n:s.regions.length, ordinals:s.regions.map(r=>r.ordinal), activeId:s.activeId,
        boxes:document.querySelectorAll('#psdCreateRegionLayer .psd-region-box').length,
        thumbs:document.querySelectorAll('#psdCreateRegionThumbnails .psd-region-thumb').length,
        badges:[...document.querySelectorAll('#psdCreateRegionLayer .psd-region-badge')].map(b=>b.textContent)};
    })()`);
    check('M7 两个框同时存在且编号①②',
      multi.n === 2 && multi.ordinals.join(',') === '1,2' && multi.boxes === 2 && multi.thumbs === 2,
      JSON.stringify(multi));
    check('M7 叠框编号①②都渲染', multi.badges.includes('①') && multi.badges.includes('②'), JSON.stringify(multi.badges));

    // 通过真实 DOM 操作：当前框（②）先写描述，再点缩略图①切换后写另一段描述。
    await evalJs(`(() => {
      const ta = document.getElementById('psdCreateRegionPrompt');
      ta.value = '提取木质标牌';
      ta.dispatchEvent(new Event('input', {bubbles: true}));
    })()`);
    await sleep(60);
    await evalJs("document.querySelector('#psdCreateRegionThumbnails .psd-region-thumb .psd-region-thumb-select').click()");
    await sleep(60);
    await evalJs(`(() => {
      const ta = document.getElementById('psdCreateRegionPrompt');
      ta.value = '提取左侧标牌';
      ta.dispatchEvent(new Event('input', {bubbles: true}));
    })()`);
    await sleep(80);
    const switchBack = await evalJs(`(() => {
      const s = window.__P4Prototype.controller.getState();
      return {active:s.activeId, a:s.regions.find(r=>r.id==='region-1').description,
        b:s.regions.find(r=>r.id==='region-2').description,
        textarea:document.getElementById('psdCreateRegionPrompt').value};
    })()`);
    check('M7 各框描述独立保存且切换后回显',
      switchBack.active === 'region-1' && switchBack.a === '提取左侧标牌'
      && switchBack.b === '提取木质标牌' && switchBack.textarea === '提取左侧标牌',
      JSON.stringify(switchBack));

    info = await imageInfo();
    await drag(srcPoint(info, 600, 300), srcPoint(info, 700, 400), 8);  // 与①无交集、与②无交集
    await waitFor("window.__P4Prototype.controller.getState().regions.length === 3");

    // 点画布上的非活动框＝切换当前选区（不新画、不报冲突）
    info = await imageInfo();
    const insideFirst = srcPoint(info, 300, 300);
    await mouse('mouseMoved', insideFirst.x, insideFirst.y, { button: 'none', buttons: 0 });
    await mouse('mousePressed', insideFirst.x, insideFirst.y, { button: 'left', buttons: 1, clickCount: 1 });
    await mouse('mouseReleased', insideFirst.x, insideFirst.y, { button: 'left', buttons: 0, clickCount: 1 });
    await sleep(100);
    const clickedBox = await evalJs(`(() => {
      const s = window.__P4Prototype.controller.getState();
      return {n:s.regions.length, active:s.activeId, gesture:!!s.gesture};
    })()`);
    check('点画布上的非活动框即切换当前选区',
      clickedBox.n === 3 && clickedBox.active === 'region-1' && clickedBox.gesture === false,
      JSON.stringify(clickedBox));

    // 起手点在框外（且离①的角足够远，避免被四角手柄接成缩放）、结果与①部分重叠 → 拒绝并保留原框
    info = await imageInfo();
    await drag(srcPoint(info, 120, 180), srcPoint(info, 350, 320), 8);
    await sleep(120);
    const conflict = await evalJs(`(() => {
      const s = window.__P4Prototype.controller.getState();
      return {n:s.regions.length, rejection:s.rejection,
        warning:document.getElementById('psdCreateRegionWarning').textContent};
    })()`);
    check('M7 重叠的框被拒绝且原框不丢',
      conflict.n === 3 && conflict.rejection === 'overlap', JSON.stringify(conflict));

    const composed = await evalJs(`(() => {
      const s = window.__P4Prototype.controller.getState();
      const meta = window.PsdRegions.composeMultiPrompt(s);
      return {ok:meta.ok, prompt:meta.prompt, required:meta.requiredTargets, regions:meta.regionCount};
    })()`);
    check('M7 合成提示词含三个编号区域与各自描述',
      composed.ok && composed.regions === 3 && composed.prompt.includes('区域1')
      && composed.prompt.includes('区域3') && composed.prompt.includes('提取左侧标牌'),
      (composed.prompt || '').slice(0, 80));
    check('M7 多框场景全程无网络请求', (await evalJs('window.__P4Prototype.networkCalls().length')) === 0);
    await screenshot('p4-multi-01-three-regions.png');

    // ---------- 四框：画满 4 个、第 5 个被拒、编号连续 ----------
    await navigate('?lang=zh&theme=dark&maxRegions=4');
    await waitFor("window.__P4Prototype.controller.getState() && document.getElementById('psdCreateImage').naturalWidth === 1600");
    await evalJs('window.__P4Prototype.startTracking()');
    const boxes4 = [
      [120, 120, 320, 300],
      [520, 120, 720, 300],
      [120, 520, 320, 700],
      [520, 520, 720, 700],
    ];
    for (const [x0, y0, x1, y1] of boxes4) {
      const i4 = await imageInfo();
      await drag(srcPoint(i4, x0, y0), srcPoint(i4, x1, y1), 8);
      await sleep(60);
    }
    await waitFor("window.__P4Prototype.controller.getState().regions.length === 4");
    const four = await evalJs(`(() => {
      const s = window.__P4Prototype.controller.getState();
      return {n:s.regions.length, ordinals:s.regions.map(r=>r.ordinal),
        boxes:document.querySelectorAll('#psdCreateRegionLayer .psd-region-box').length,
        thumbs:document.querySelectorAll('#psdCreateRegionThumbnails .psd-region-thumb').length,
        handles:document.querySelectorAll('#psdCreateRegionLayer .psd-region-handle').length};
    })()`);
    check('M8 四个框并存、编号①②③④、缩略图与叠框一致',
      four.n === 4 && four.ordinals.join(',') === '1,2,3,4' && four.boxes === 4
      && four.thumbs === 4 && four.handles === 4, JSON.stringify(four));

    // 第 5 个框落在空白处，应提示到上限且不改变数量
    const i5 = await imageInfo();
    await drag(srcPoint(i5, 900, 520), srcPoint(i5, 1050, 640), 8);
    await sleep(120);
    const fifth = await evalJs(`(() => {
      const s = window.__P4Prototype.controller.getState();
      return {n:s.regions.length, rejection:s.rejection,
        warning:document.getElementById('psdCreateRegionWarning').textContent};
    })()`);
    check('M8 第 5 个框被拒绝且原四框不动',
      fifth.n === 4 && fifth.rejection === 'limit', JSON.stringify(fifth));

    // 删除①后按现存顺序重排，新框接续④且 id 不复用
    await evalJs("document.querySelector('#psdCreateRegionThumbnails .psd-region-thumb .psd-region-thumb-remove').click()");
    await sleep(120);
    const afterDelete = await evalJs(`(() => {
      const s = window.__P4Prototype.controller.getState();
      return {n:s.regions.length, ordinals:s.regions.map(r=>r.ordinal), ids:s.regions.map(r=>r.id),
        badges:[...document.querySelectorAll('#psdCreateRegionLayer .psd-region-badge')].map(b=>b.textContent).sort()};
    })()`);
    check('M8 删除后编号按现存顺序重排①②③',
      afterDelete.n === 3 && afterDelete.ordinals.join(',') === '1,2,3'
      && afterDelete.ids.join(',') === 'region-2,region-3,region-4'
      && afterDelete.badges.join('') === '①②③', JSON.stringify(afterDelete));

    const i4b = await imageInfo();
    await drag(srcPoint(i4b, 900, 520), srcPoint(i4b, 1050, 640), 8);
    await waitFor("window.__P4Prototype.controller.getState().regions.length === 4");
    const resequenced = await evalJs(`(() => {
      const s = window.__P4Prototype.controller.getState();
      return {ordinals:s.regions.map(r=>r.ordinal), ids:s.regions.map(r=>r.id)};
    })()`);
    check('M8 新框接续④且 id 不复用',
      resequenced.ordinals.join(',') === '1,2,3,4'
      && resequenced.ids.join(',') === 'region-2,region-3,region-4,region-5'
      && new Set(resequenced.ids).size === 4, JSON.stringify(resequenced));

    const fourComposed = await evalJs(`(() => {
      const meta = window.PsdRegions.composeMultiPrompt(window.__P4Prototype.controller.getState());
      return {ok:meta.ok, regions:meta.regionCount, length:meta.length, prompt:meta.prompt};
    })()`);
    check('M8 四框合成一条说明、长度在 2000 内',
      fourComposed.ok && fourComposed.regions === 4 && fourComposed.length <= 2000,
      `${fourComposed.regions}/${fourComposed.length}`);
    await screenshot('p4-multi-04-four-regions.png');

    const userAgent = await evalJs('navigator.userAgent');
    fs.writeFileSync(path.join(OUT_DIR, 'report.json'), JSON.stringify({
      testedAt: new Date().toISOString(), userAgent, viewportsTested, geometryErrors, networkCallsObserved: 0, results,
    }, null, 2));
    console.log(`ALL PASS ${results.length}`);
    cdp.close();
  } finally {
    cleanup();
  }
}
main().then(() => process.exit(0)).catch(error => { console.error(error.stack || error); process.exitCode = 1; });
