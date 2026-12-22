import fs from 'node:fs';
import path from 'node:path';
import { launchBrowser, closeBrowser, evaluate, waitFor, navigate, sleep } from './cdp.mjs';

const args = process.argv.slice(2);
const arg = (name, fallback = '') => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 ? args[index + 1] : fallback;
};
const WORKDIR = path.resolve(arg('workdir', '.tmp/canvas-perf'));
const TAG = arg('tag', 'p5-save');
const SAVE_DELAY = Number(arg('save-delay', '0'));
const PASTES = Number(arg('pastes', '10'));
const IDLE_MS = Number(arg('idle', '20000'));

const state = JSON.parse(fs.readFileSync(path.join(WORKDIR, 'server_state.json'), 'utf8'));
const BASELINE = path.join(WORKDIR, 'baselines');
const RESULTS_DIR = path.join(WORKDIR, 'results');
fs.mkdirSync(RESULTS_DIR, { recursive: true });
const B64 = fs.readFileSync(state.paste_source, 'base64');
const CANVAS = 'large';
const EXPECT = 300;

function resetCanvas() {
  const dst = path.join(state.code, 'data', 'canvases', `${state.canvases[CANVAS]}.json`);
  const tmp = `${dst}.p5tmp`;
  fs.copyFileSync(path.join(BASELINE, `${CANVAS}.json`), tmp);
  for (let attempt = 0; attempt < 12; attempt += 1) {
    try { fs.renameSync(tmp, dst); return; } catch (_) { /* 服务端占用 */ }
    const until = Date.now() + 120;
    while (Date.now() < until) { /* 退避 */ }
  }
  throw new Error('无法重置画布');
}

const INSTALL = (delay) => {
  window.__p5 = { longTasks: [] };
  try {
    const po = new PerformanceObserver((list) => {
      for (const e of list.getEntries()) window.__p5.longTasks.push({ start: e.startTime, duration: e.duration });
    });
    po.observe({ entryTypes: ['longtask'] });
  } catch (e) { /* 忽略 */ }
  window.__p5SaveDelay = delay;
  if (window.__p5SaveDelay > 0) {
    const originalFetch = window.fetch;
    window.fetch = function delayedFetch(input, init) {
      const url = typeof input === 'string' ? input : (input && input.url) || '';
      if (url.includes('/operations')) {
        return new Promise((resolve) => setTimeout(resolve, window.__p5SaveDelay)).then(() => originalFetch(input, init));
      }
      return originalFetch(input, init);
    };
  }
};

const PASTE = `(async () => {
  const bytes = Uint8Array.from(atob(${JSON.stringify(B64)}), (c) => c.charCodeAt(0));
  const dt = new DataTransfer();
  dt.items.add(new File([bytes], 'p5.png', {type:'image/png'}));
  const oldIds = new Set(nodes.map((n) => n.id));
  const event0 = performance.now();
  const t = { nodeFrame:null, imageFrame:null, id:null, timeout:false };
  window.dispatchEvent(new ClipboardEvent('paste', {clipboardData:dt, bubbles:true, cancelable:true}));
  await new Promise((resolve) => {
    const deadline = performance.now() + 60000;
    let nodeSeen = false, imageSeen = false, extra = 0;
    const step = () => {
      const now = performance.now();
      if (!nodeSeen) {
        const created = nodes.find((n) => !oldIds.has(n.id));
        if (created) { nodeSeen = true; t.nodeFrame = now; t.id = created.id; }
      }
      if (nodeSeen && !imageSeen) {
        const img = world.querySelector('.image-node[data-id="' + CSS.escape(t.id) + '"] img.node-img');
        if (img && img.complete && img.naturalWidth > 0) { imageSeen = true; t.imageFrame = now; }
      }
      if (nodeSeen && imageSeen && ++extra >= 2) { resolve(); return; }
      if (now > deadline) { t.timeout = true; resolve(); return; }
      requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  });
  return { event0, t, nodeCount: nodes.length };
})()`;

async function clickEmpty(cdp) {
  const box = await evaluate(cdp, `(() => { const r = shell.getBoundingClientRect(); return {x:r.x, y:r.y, w:r.width, h:r.height}; })()`);
  for (const [fx, fy] of [[0.52, 0.74], [0.34, 0.86]]) {
    const point = { x: Math.round(box.x + box.w * fx), y: Math.round(box.y + box.h * fy) };
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...point, button: 'left', clickCount: 1, buttons: 1 });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point, button: 'left', buttons: 0, clickCount: 1 });
    await sleep(80);
    if (!(await evaluate(cdp, 'selectedId'))) return true;
  }
  return false;
}

async function main() {
  resetCanvas();
  const browser = await launchBrowser({ width: 1440, height: 900 });
  const { cdp } = browser;
  const saves = { requests: [], active: new Map(), finished: 0, failed: 0 };
  cdp.on('Network.requestWillBeSent', (p) => {
    if (p.request.url.split('?')[0].endsWith('/operations')) {
      let kind = 'unknown';
      let operationId = '';
      let nodeId = '';
      try {
        const payload = JSON.parse(p.request.postData || '{}');
        kind = payload.kind || 'unknown';
        operationId = payload.operation_id || '';
        nodeId = payload.node_id || payload.node?.id || '';
      } catch (_) { /* 非 JSON 载荷 */ }
      saves.requests.push({ at: Date.now(), id: p.requestId, kind, operationId, nodeId });
      saves.active.set(p.requestId, Date.now());
    }
  });
  cdp.on('Network.loadingFinished', (p) => {
    if (saves.active.has(p.requestId)) { saves.finished += 1; saves.active.delete(p.requestId); }
  });
  cdp.on('Network.loadingFailed', (p) => {
    if (saves.active.has(p.requestId)) { saves.failed += 1; saves.active.delete(p.requestId); }
  });
  try {
    await cdp.send('Network.setCookie', { name: 'studio_session', value: state.session_token, url: state.base_url, path: '/' });
    await navigate(cdp, `${state.base_url}/static/smart-canvas.html?id=${state.canvases[CANVAS]}`);
    await waitFor(cdp, `typeof canvas!=='undefined' && canvas && canvas.id===${JSON.stringify(state.canvases[CANVAS])} && nodes.length===${EXPECT} && document.readyState==='complete'`, 120000, 50);
    await waitFor(cdp, "(() => { const imgs=[...document.querySelectorAll('#world img')]; return imgs.length>0 && imgs.every(i => i.complete && i.naturalWidth>0); })()", 180000, 100);
    await waitFor(cdp, "typeof canvasDirty!=='undefined' && !canvasDirty && !canvasSyncInFlight", 30000, 100);
    await sleep(IDLE_MS);
    await evaluate(cdp, `(${INSTALL.toString()})(${SAVE_DELAY})`);
    const opsStart = Date.now();
    for (let i = 0; i < PASTES; i += 1) {
      await clickEmpty(cdp);
      await evaluate(cdp, PASTE);
      await sleep(120);
    }
    const opsMs = Date.now() - opsStart;
    const opsSaves = saves.requests.length;
    const opsFinished = saves.finished;
    await evaluate(cdp, 'window.__p5.longTasks = [];');
    await clickEmpty(cdp);
    const pasteStart = Date.now();
    const result = await evaluate(cdp, PASTE);
    const nodesAfter = await evaluate(cdp, 'nodes.length');
    const recoverStart = Date.now();
    let recovered = false;
    while (Date.now() - recoverStart < 60000) {
      const quiet = await evaluate(cdp, "!canvasDirty && !canvasSyncInFlight");
      if (quiet && saves.active.size === 0) { recovered = true; break; }
      await sleep(100);
    }
    const recoveryMs = Date.now() - recoverStart;
    const longTasks = await evaluate(cdp, '(() => { const t = window.__p5.longTasks; return { count: t.length, sum: Math.round(t.reduce((s, e) => s + e.duration, 0) * 10) / 10 }; })()');
    const report = {
      tag: TAG, saveDelayMs: SAVE_DELAY, pastes: PASTES, idleMs: IDLE_MS,
      ok: !result.t.timeout && nodesAfter === EXPECT + PASTES + 1,
      opsMs,
      savesDuringOps: opsSaves,
      savesFinishedDuringOps: opsFinished,
      nodesAfter,
      pasteToNodeMs: Math.round((result.t.nodeFrame - result.event0) * 10) / 10,
      pasteToImageMs: Math.round((result.t.imageFrame - result.event0) * 10) / 10,
      pasteLongTasks: longTasks,
      totalSaves: saves.requests.length,
      kindCounts: saves.requests.reduce((acc, r) => { acc[r.kind] = (acc[r.kind] || 0) + 1; return acc; }, {}),
      distinctOperationIds: new Set(saves.requests.map((r) => r.operationId).filter(Boolean)).size,
      duplicateOperationIds: saves.requests.length - new Set(saves.requests.map((r) => r.operationId).filter(Boolean)).size,
      distinctNodeIds: new Set(saves.requests.map((r) => r.nodeId).filter(Boolean)).size,
      createsPerNode: (() => {
        const counts = {};
        for (const r of saves.requests) if (r.nodeId) counts[r.nodeId] = (counts[r.nodeId] || 0) + 1;
        const values = Object.values(counts);
        return values.length ? { max: Math.max(...values), avg: Math.round((values.reduce((a, b) => a + b, 0) / values.length) * 10) / 10 } : null;
      })(),
      totalSaveFailures: saves.failed,
      pendingSavesAtEnd: saves.active.size,
      recoveryMs: recovered ? recoveryMs : null,
      recovered,
      wallMs: Date.now() - pasteStart + opsMs,
    };
    fs.writeFileSync(path.join(RESULTS_DIR, `${TAG}.json`), JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report, null, 2));
  } finally {
    await closeBrowser(browser);
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
