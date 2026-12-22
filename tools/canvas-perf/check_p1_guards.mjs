import fs from 'node:fs';
import path from 'node:path';
import { launchBrowser, closeBrowser, evaluate, waitFor, navigate, sleep } from './cdp.mjs';

const args = process.argv.slice(2);
const arg = (name, fallback = '') => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 ? args[index + 1] : fallback;
};
const WORKDIR = path.resolve(arg('workdir', '.tmp/canvas-perf'));
const STATE_FILE = path.resolve(arg('state', path.join(WORKDIR, 'ab/exp/server_state.json')));
const TAG = arg('tag', 'p1-guards');

const state = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
const baselineDir = path.join(path.dirname(STATE_FILE), 'baselines');
const KEY = 'large';
const b64 = fs.readFileSync(state.paste_source, 'base64');

function resetCanvas() {
  const dst = path.join(state.code, 'data', 'canvases', `${state.canvases[KEY]}.json`);
  const tmp = `${dst}.guardtmp`;
  fs.copyFileSync(path.join(baselineDir, `${KEY}.json`), tmp);
  for (let attempt = 0; attempt < 12; attempt += 1) {
    try { fs.renameSync(tmp, dst); return; } catch (_) { /* 服务端可能占用 */ }
    const until = Date.now() + 120;
    while (Date.now() < until) { /* 退避 */ }
  }
  throw new Error('无法重置画布文件');
}

const PASTE = `(async () => {
  const bytes = Uint8Array.from(atob(${JSON.stringify(b64)}), (c) => c.charCodeAt(0));
  const dt = new DataTransfer();
  dt.items.add(new File([bytes], 'guard.png', {type:'image/png'}));
  const oldIds = new Set(nodes.map((n) => n.id));
  window.dispatchEvent(new ClipboardEvent('paste', {clipboardData:dt, bubbles:true, cancelable:true}));
  const end = performance.now() + 30000;
  let created = null;
  while (performance.now() < end) {
    created = nodes.find((n) => !oldIds.has(n.id));
    if (created) {
      const img = world.querySelector('.image-node[data-id="' + CSS.escape(created.id) + '"] img.node-img');
      if (img && img.complete && img.naturalWidth > 0) return { id: created.id, type: created.type, total: nodes.length, naturalWidth: img.naturalWidth, priority: img.getAttribute('fetchpriority') };
    }
    await new Promise((r) => requestAnimationFrame(r));
  }
  return { timeout: true, total: nodes.length };
})()`;

async function main() {
  resetCanvas();
  const browser = await launchBrowser({ width: 1440, height: 900 });
  const report = { state: STATE_FILE, checks: {} };
  try {
    await browser.cdp.send('Network.setCookie', { name: 'studio_session', value: state.session_token, url: state.base_url, path: '/' });
    await navigate(browser.cdp, `${state.base_url}/static/smart-canvas.html?id=${state.canvases[KEY]}`);
    await waitFor(browser.cdp, `typeof canvas!=='undefined' && canvas && canvas.id===${JSON.stringify(state.canvases[KEY])} && nodes.length===300`, 120000, 50);
    await waitFor(browser.cdp, "(() => { const imgs=[...document.querySelectorAll('#world img')]; return imgs.length>0 && imgs.every(i => i.complete && i.naturalWidth>0); })()", 180000, 100);
    await sleep(300);
    report.before = await evaluate(browser.cdp, 'nodes.length');

    const first = await evaluate(browser.cdp, PASTE);
    report.afterPaste = first;
    report.afterPasteNodeCount = await evaluate(browser.cdp, 'nodes.length');
    report.domHasNode = await evaluate(browser.cdp, `!!world.querySelector('.image-node[data-id="' + CSS.escape(${JSON.stringify(first.id || '')}) + '"]')`);

    await evaluate(browser.cdp, 'performUndo()');
    await sleep(400);
    report.afterUndoNodeCount = await evaluate(browser.cdp, 'nodes.length');
    report.afterUndoNodeGone = await evaluate(browser.cdp, `!nodes.some(n => n.id === ${JSON.stringify(first.id || '')})`);
    report.afterUndoDomGone = await evaluate(browser.cdp, `!world.querySelector('.image-node[data-id="' + CSS.escape(${JSON.stringify(first.id || '')}) + '"]')`);

    const second = await evaluate(browser.cdp, PASTE);
    report.secondPaste = second;
    report.secondPasteNodeCount = await evaluate(browser.cdp, 'nodes.length');

    report.exceptions = await evaluate(browser.cdp, '0');
    report.checks = {
      pastedOne: report.afterPasteNodeCount === 301,
      domRendered: report.domHasNode === true,
      undoRestored: report.afterUndoNodeCount === 300 && report.afterUndoNodeGone === true && report.afterUndoDomGone === true,
      secondPasteWorks: report.secondPasteNodeCount === 301 && !report.secondPaste?.timeout,
      imageVisible: first && !first.timeout && first.naturalWidth > 0,
    };
    report.allPass = Object.values(report.checks).every(Boolean);
    console.log(JSON.stringify(report, null, 2));
    fs.writeFileSync(path.join(WORKDIR, 'results', `${TAG}.json`), JSON.stringify(report, null, 2));
  } finally {
    await closeBrowser(browser);
    console.log('DONE', TAG, 'allPass=', report.allPass);
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
