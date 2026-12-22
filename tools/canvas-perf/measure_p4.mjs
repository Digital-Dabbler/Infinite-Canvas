import fs from 'node:fs';
import path from 'node:path';
import { launchBrowser, closeBrowser, evaluate, waitFor, navigate, sleep } from './cdp.mjs';

const args = process.argv.slice(2);
const arg = (name, fallback = '') => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 ? args[index + 1] : fallback;
};
const WORKDIR = path.resolve(arg('workdir', '.tmp/canvas-perf'));
const TAG = arg('tag', 'p4-accumulation');
const CANVAS = arg('canvas', 'large');
const IDLE_MS = Number(arg('idle', '30000'));

const state = JSON.parse(fs.readFileSync(path.join(WORKDIR, 'server_state.json'), 'utf8'));
const BASELINE = path.join(WORKDIR, 'baselines');
const RESULTS_DIR = path.join(WORKDIR, 'results');
fs.mkdirSync(RESULTS_DIR, { recursive: true });
const B64 = fs.readFileSync(state.paste_source, 'base64');
const EXPECT = { empty: 0, download_empty: 1, large: 300, download_large: 300 };

function resetCanvas() {
  const dst = path.join(state.code, 'data', 'canvases', `${state.canvases[CANVAS]}.json`);
  const tmp = `${dst}.p4tmp`;
  fs.copyFileSync(path.join(BASELINE, `${CANVAS}.json`), tmp);
  for (let attempt = 0; attempt < 12; attempt += 1) {
    try { fs.renameSync(tmp, dst); return; } catch (_) { /* 服务端占用 */ }
    const until = Date.now() + 120;
    while (Date.now() < until) { /* 退避 */ }
  }
  throw new Error('无法重置画布');
}

const INSTALL_WATCH = () => {
  window.__p4 = { longTasks: [] };
  try {
    const po = new PerformanceObserver((list) => {
      for (const e of list.getEntries()) window.__p4.longTasks.push({ start: e.startTime, duration: e.duration });
    });
    po.observe({ entryTypes: ['longtask'] });
    window.__p4.po = po;
  } catch (e) { /* 忽略 */ }
};

const DO_PASTE = (b64) => `(async () => {
  const bytes = Uint8Array.from(atob(${JSON.stringify(b64)}), (c) => c.charCodeAt(0));
  const dt = new DataTransfer();
  dt.items.add(new File([bytes], 'p4.png', {type:'image/png'}));
  const oldIds = new Set(nodes.map((n) => n.id));
  const event0 = performance.now();
  const t = { nodeFrame:null, imageFrame:null, timeout:false, id:null };
  window.dispatchEvent(new ClipboardEvent('paste', {clipboardData:dt, bubbles:true, cancelable:true}));
  await new Promise((resolve) => {
    const deadline = performance.now() + 60000;
    let nodeSeen = false, imageSeen = false, extra = 0;
    const step = () => {
      const now = performance.now();
      if (!nodeSeen) {
        const created = nodes.find((n) => !oldIds.has(n.id));
        if (created) { t.nodeFrame = now; nodeSeen = true; t.id = created.id; }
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
  // 右下角有悬浮按钮，避开它；这里选画布中下部空白处。
  for (const [fx, fy] of [[0.52, 0.74], [0.34, 0.86], [0.72, 0.52]]) {
    const point = { x: Math.round(box.x + box.w * fx), y: Math.round(box.y + box.h * fy) };
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...point, button: 'left', clickCount: 1, buttons: 1 });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point, button: 'left', buttons: 0, clickCount: 1 });
    await sleep(90);
    const selected = await evaluate(cdp, 'selectedId');
    if (!selected) return true;
  }
  return false;
}

async function ops(cdp, kind, count) {
  const box = await evaluate(cdp, `(() => { const r = shell.getBoundingClientRect(); return {x:r.x, y:r.y, w:r.width, h:r.height}; })()`);
  const cx = Math.round(box.x + box.w * 0.62);
  const cy = Math.round(box.y + box.h * 0.62);
  if (kind === 'pan') {
    for (let i = 0; i < count; i += 1) {
      const dx = i % 2 === 0 ? -120 : 120;
      await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: cx, y: cy, button: 'left', clickCount: 1, buttons: 1 });
      for (let step = 1; step <= 4; step += 1) {
        await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: cx + (dx * step) / 4, y: cy, button: 'left', buttons: 1 });
      }
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: cx + dx, y: cy, button: 'left', buttons: 0, clickCount: 1 });
      await sleep(60);
    }
    return;
  }
  if (kind === 'zoom') {
    for (let i = 0; i < count; i += 1) {
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: cx, y: cy, deltaX: 0, deltaY: -120 });
      await sleep(80);
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: cx, y: cy, deltaX: 0, deltaY: 120 });
      await sleep(80);
    }
    return;
  }
  if (kind === 'drag') {
    for (let i = 0; i < count; i += 1) {
      const point = await evaluate(cdp, `(() => {
        const el = world.querySelectorAll('.image-node')[${i} % 12];
        const r = el.getBoundingClientRect();
        return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + 18) };
      })()`);
      await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: point.x, y: point.y, button: 'left', clickCount: 1, buttons: 1 });
      for (let step = 1; step <= 4; step += 1) {
        await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x + step * 12, y: point.y + step * 8, button: 'left', buttons: 1 });
      }
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: point.x + 48, y: point.y + 32, button: 'left', buttons: 0, clickCount: 1 });
      await sleep(60);
    }
    return;
  }
  if (kind === 'paste10') {
    for (let i = 0; i < count; i += 1) {
      // 选中状态下粘贴会走“替换已有图”分支；先点空白取消选中，确保是“新建”。
      await clickEmpty(cdp);
      await evaluate(cdp, DO_PASTE(B64));
      await sleep(150);
    }
  }
}

async function runSequence(kind) {
  resetCanvas();
  const browser = await launchBrowser({ width: 1440, height: 900 });
  const net = { active: new Set() };
  const { cdp } = browser;
  try {
    cdp.on('Network.requestWillBeSent', (p) => { if (p.request.url.includes('/api/media-preview')) net.active.add(p.requestId); });
    cdp.on('Network.loadingFinished', (p) => net.active.delete(p.requestId));
    cdp.on('Network.loadingFailed', (p) => net.active.delete(p.requestId));
    await cdp.send('Network.setCookie', { name: 'studio_session', value: state.session_token, url: state.base_url, path: '/' });
    const navAt = Date.now();
    await navigate(cdp, `${state.base_url}/static/smart-canvas.html?id=${state.canvases[CANVAS]}`);
    await waitFor(cdp, `typeof canvas!=='undefined' && canvas && canvas.id===${JSON.stringify(state.canvases[CANVAS])} && nodes.length===${EXPECT[CANVAS]} && document.readyState==='complete'`, 120000, 50);
    await waitFor(cdp, "(() => { const imgs=[...document.querySelectorAll('#world img')]; return imgs.length>0 && imgs.every(i => i.complete && i.naturalWidth>0); })()", 180000, 100);
    await waitFor(cdp, "typeof canvasDirty!=='undefined' && !canvasDirty && !canvasSyncInFlight", 30000, 100);
    const loadMs = Date.now() - navAt;
    await sleep(IDLE_MS);
    await evaluate(cdp, `(${INSTALL_WATCH.toString()})()`);
    const opsAt = Date.now();
    if (kind !== 'control') await ops(cdp, kind, kind === 'paste10' ? 10 : kind === 'drag' ? 10 : 10);
    const opsMs = Date.now() - opsAt;
    const opsLong = await evaluate(cdp, `(() => { const t = window.__p4.longTasks; return { count: t.length, sum: Math.round(t.reduce((s, e) => s + e.duration, 0) * 10) / 10, max: t.length ? Math.round(Math.max(...t.map(e => e.duration)) * 10) / 10 : 0 }; })()`);
    await evaluate(cdp, 'window.__p4.longTasks = [];');
    await clickEmpty(cdp); // 取消任何选中，保证测的是“新建节点”
    const pasteAt = Date.now();
    const result = await evaluate(cdp, DO_PASTE(B64));
    const nodesAfter = await evaluate(cdp, 'nodes.length');
    // 恢复：等保存与预览都静默，最多 30 秒。
    const recoverStart = Date.now();
    let recovered = false;
    while (Date.now() - recoverStart < 30000) {
      const quiet = await evaluate(cdp, "!canvasDirty && !canvasSyncInFlight");
      if (quiet && net.active.size === 0) { recovered = true; break; }
      await sleep(100);
    }
    const recoveryMs = Date.now() - recoverStart;
    const pasteLong = await evaluate(cdp, `(() => { const t = window.__p4.longTasks; return { count: t.length, sum: Math.round(t.reduce((s, e) => s + e.duration, 0) * 10) / 10 }; })()`);
    return {
      kind,
      ok: !result.t.timeout && nodesAfter === EXPECT[CANVAS] + (kind === 'paste10' ? 11 : 1),
      loadMs, idleMs: IDLE_MS, opsMs,
      opsLongTasks: opsLong,
      pasteToNodeMs: Math.round((result.t.nodeFrame - result.event0) * 10) / 10,
      pasteToImageMs: Math.round((result.t.imageFrame - result.event0) * 10) / 10,
      nodesBeforePaste: nodesAfter - 1,
      nodesAfter,
      activePreviewAtPaste: net.active.size,
      recoveryMs: recovered ? recoveryMs : null,
      recovered,
      pasteLongTasks: pasteLong,
      totalWallMs: Date.now() - pasteAt + opsMs,
    };
  } finally {
    await closeBrowser(browser);
  }
}

async function main() {
  const kinds = arg('kinds', 'control,paste10,pan,zoom,drag').split(',');
  const trials = [];
  const file = path.join(RESULTS_DIR, `${TAG}.json`);
  for (const kind of kinds) {
    const entry = await runSequence(kind);
    trials.push(entry);
    fs.writeFileSync(file, JSON.stringify({ tag: TAG, canvas: CANVAS, idleMs: IDLE_MS, trials }, null, 2));
    console.log(
      `${kind.padEnd(8)} ok=${entry.ok} paste→node=${entry.pasteToNodeMs} paste→img=${entry.pasteToImageMs}`,
      `opsLong=${entry.opsLongTasks.sum}ms(${entry.opsLongTasks.count}个) nodes=${entry.nodesBeforePaste}→${entry.nodesAfter}`,
      `activePreview=${entry.activePreviewAtPaste} recovery=${entry.recovered ? entry.recoveryMs + 'ms' : '超时'}`,
    );
  }
  console.log('DONE', TAG, '->', file);
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
