import fs from 'node:fs';
import path from 'node:path';
import { launchBrowser, closeBrowser, evaluate, waitFor, navigate, sleep } from './cdp.mjs';

const args = process.argv.slice(2);
const arg = (name, fallback = '') => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 ? args[index + 1] : fallback;
};
const WORKDIR = path.resolve(arg('workdir', '.tmp/canvas-perf'));
const TAG = arg('tag', 'p5-save-dup');
const CANVAS = 'large';
const PASTES = Number(arg('pastes', '2'));
const SPACING = Number(arg('spacing', '1200'));

const state = JSON.parse(fs.readFileSync(path.join(WORKDIR, 'server_state.json'), 'utf8'));
const BASELINE = path.join(WORKDIR, 'baselines');
const RESULTS_DIR = path.join(WORKDIR, 'results');
fs.mkdirSync(RESULTS_DIR, { recursive: true });
const B64 = fs.readFileSync(state.paste_source, 'base64');

function resetCanvas() {
  const dst = path.join(state.code, 'data', 'canvases', `${state.canvases[CANVAS]}.json`);
  const tmp = `${dst}.p5dtmp`;
  fs.copyFileSync(path.join(BASELINE, `${CANVAS}.json`), tmp);
  for (let attempt = 0; attempt < 12; attempt += 1) {
    try { fs.renameSync(tmp, dst); return; } catch (_) { /* 占用 */ }
    const until = Date.now() + 120;
    while (Date.now() < until) { /* 退避 */ }
  }
  throw new Error('无法重置画布');
}

const PASTE = `(async () => {
  const bytes = Uint8Array.from(atob(${JSON.stringify(B64)}), (c) => c.charCodeAt(0));
  const dt = new DataTransfer();
  dt.items.add(new File([bytes], 'p5d.png', {type:'image/png'}));
  const oldIds = new Set(nodes.map((n) => n.id));
  const t = { nodeFrame:null, id:null, timeout:false };
  window.dispatchEvent(new ClipboardEvent('paste', {clipboardData:dt, bubbles:true, cancelable:true}));
  await new Promise((resolve) => {
    const deadline = performance.now() + 30000;
    const step = () => {
      if (!t.nodeFrame) {
        const created = nodes.find((n) => !oldIds.has(n.id));
        if (created) { t.nodeFrame = performance.now(); t.id = created.id; }
      }
      if (t.nodeFrame) { resolve(); return; }
      if (performance.now() > deadline) { t.timeout = true; resolve(); return; }
      requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  });
  return t;
})()`;

async function main() {
  resetCanvas();
  const browser = await launchBrowser({ width: 1440, height: 900 });
  const { cdp } = browser;
  const requests = [];
  cdp.on('Network.requestWillBeSent', (p) => {
    if (p.request.url.split('?')[0].endsWith('/operations')) {
      let payload = null;
      try { payload = JSON.parse(p.request.postData || '{}'); payload.__rawLength = (p.request.postData || '').length; } catch (_) { payload = null; }
      requests.push({ at: Date.now(), payload });
    }
  });
  try {
    await cdp.send('Network.setCookie', { name: 'studio_session', value: state.session_token, url: state.base_url, path: '/' });
    await navigate(cdp, `${state.base_url}/static/smart-canvas.html?id=${state.canvases[CANVAS]}`);
    await waitFor(cdp, `typeof canvas!=='undefined' && canvas && canvas.id===${JSON.stringify(state.canvases[CANVAS])} && nodes.length===300 && document.readyState==='complete'`, 120000, 50);
    await waitFor(cdp, "(() => { const imgs=[...document.querySelectorAll('#world img')]; return imgs.length>0 && imgs.every(i => i.complete && i.naturalWidth>0); })()", 180000, 100);
    await waitFor(cdp, "typeof canvasDirty!=='undefined' && !canvasDirty && !canvasSyncInFlight", 30000, 100);
    await sleep(8000); // 静置观察有没有自发保存
    const idleRequests = requests.length;
    const t0 = requests.length;
    const box = await evaluate(cdp, `(() => { const r = shell.getBoundingClientRect(); return {x:r.x, y:r.y, w:r.width, h:r.height}; })()`);
    const point = { x: Math.round(box.x + box.w * 0.52), y: Math.round(box.y + box.h * 0.74) };
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...point, button: 'left', clickCount: 1, buttons: 1 });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point, button: 'left', buttons: 0, clickCount: 1 });
    await sleep(100);
    const pasted = [];
    const emptyClick = async () => {
      await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...point, button: 'left', clickCount: 1, buttons: 1 });
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point, button: 'left', buttons: 0, clickCount: 1 });
      await sleep(120);
    };
    for (let i = 0; i < PASTES; i += 1) {
      await emptyClick();
      pasted.push(await evaluate(cdp, PASTE));
      await sleep(SPACING);
    }
    await sleep(3000);
    const after = requests.slice(t0);
    // 旧接口是“一次请求一个操作”，操作就写在载荷顶层。
    const ops = after.map((r) => r.payload || {}).filter((o) => o.kind);
    const ids = ops.map((o) => o.operation_id || '');
    const counts = {};
    for (const id of ids) counts[id] = (counts[id] || 0) + 1;
    const duplicated = Object.entries(counts).filter(([, n]) => n > 1);
    const report = {
      tag: TAG,
      idleSaveRequestsIn8s: idleRequests,
      pasteCount: PASTES,
      saveRequestsAfterPaste: after.length,
      operationsSubmitted: ids.length,
      distinctOperationIds: Object.keys(counts).length,
      duplicatedIds: duplicated.length,
      maxRepeats: duplicated.length ? Math.max(...duplicated.map(([, n]) => n)) : 1,
      sampleDuplicates: duplicated.slice(0, 3),
      opsPerRequest: after.map(() => 1),
      pasted,
      nodeCount: await evaluate(cdp, 'nodes.length'),
      kinds: [...new Set(ops.map((o) => o.kind || 'unknown'))],
      kindCounts: ops.reduce((acc, o) => { const k = o.kind || 'unknown'; acc[k] = (acc[k] || 0) + 1; return acc; }, {}),
      payloadKeys: [...new Set(after.map((r) => Object.keys(r.payload || {}).filter((k) => k !== '__rawLength').join(',')))],
      payloadLengths: after.map((r) => r.payload?.__rawLength ?? 0),
      firstPayloadPreview: JSON.stringify(after[0]?.payload || {}).slice(0, 500),
    };
    fs.writeFileSync(path.join(RESULTS_DIR, `${TAG}.json`), JSON.stringify(report, null, 2));
    console.log(JSON.stringify({
      idleSaveRequestsIn8s: report.idleSaveRequestsIn8s,
      saveRequestsAfterPaste: report.saveRequestsAfterPaste,
      operationsSubmitted: report.operationsSubmitted,
      distinctOperationIds: report.distinctOperationIds,
      duplicatedIds: report.duplicatedIds,
      maxRepeats: report.maxRepeats,
      opsPerRequest: report.opsPerRequest,
      kinds: report.kinds,
      payloadKeys: report.payloadKeys,
      payloadLengths: report.payloadLengths,
      firstPayloadPreview: report.firstPayloadPreview,
      pasted: report.pasted,
      nodeCount: report.nodeCount,
    }, null, 2));
  } finally {
    await closeBrowser(browser);
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
