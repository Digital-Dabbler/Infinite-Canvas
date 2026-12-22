import fs from 'node:fs';
import path from 'node:path';
import { launchBrowser, closeBrowser, evaluate, waitFor, navigate, sleep } from './cdp.mjs';

const args = process.argv.slice(2);
const arg = (name, fallback = '') => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 ? args[index + 1] : fallback;
};
const flag = (name) => args.includes(`--${name}`);

const WORKDIR = path.resolve(arg('workdir', '.tmp/canvas-perf'));
const MODE = arg('mode', 'warm');          // warm | fresh
const KEY = arg('canvas', 'large');
const N = Number(arg('n', '3'));
const TAG = arg('tag', `p1-profile-${MODE}-${KEY}`);

const state = JSON.parse(fs.readFileSync(path.join(WORKDIR, 'server_state.json'), 'utf8'));
const RESULTS_DIR = path.join(WORKDIR, 'results');
const BASELINE_DIR = path.join(WORKDIR, 'baselines');
fs.mkdirSync(RESULTS_DIR, { recursive: true });
const PASTE_B64 = fs.readFileSync(state.paste_source, 'base64');
const EXPECT = { empty: 0, download_empty: 1, large: 300, download_large: 300 };

function resetCanvas(key) {
  const dst = path.join(state.code, 'data', 'canvases', `${state.canvases[key]}.json`);
  const tmp = `${dst}.proftmp`;
  fs.copyFileSync(path.join(BASELINE_DIR, `${key}.json`), tmp);
  fs.renameSync(tmp, dst);
}

const wrapScript = () => {
  const names = [
    'pushUndo', 'render', 'createNode', 'createMediaUploadNodeAt', 'appendImagesToSmartNode',
    'uploadFiles', 'scheduleSave', 'saveCanvas', 'measureSmartNodeImages', 'bindNodeEvents',
    'updateComposer', 'renderMinimap', 'renderSmartOutline', 'scheduleSmartPostRenderMediaWork',
  ];
  window.__prof = { events: [], counts: {} };
  const record = (name, start, end) => {
    window.__prof.events.push({ name, start, end, dur: end - start });
    window.__prof.counts[name] = (window.__prof.counts[name] || 0) + 1;
  };
  for (const name of names) {
    const original = window[name];
    if (typeof original !== 'function') continue;
    window[name] = function wrapped(...inner) {
      const start = performance.now();
      try { return original.apply(this, inner); } finally { record(name, start, performance.now()); }
    };
  }
  if (window.lucide && typeof window.lucide.createIcons === 'function') {
    window.__lucideOriginal = window.lucide.createIcons;
    window.lucide.createIcons = function wrapped(...inner) {
      const start = performance.now();
      try { return window.__lucideOriginal.apply(this, inner); } finally { record('lucide.createIcons', start, performance.now()); }
    };
  }
  window.__profInstalled = true;
};

const pasteScript = (filename) => `(async () => {
  const bytes = Uint8Array.from(atob(window.__PASTE_B64), (c) => c.charCodeAt(0));
  const file = new File([bytes], ${JSON.stringify(filename)}, {type:'image/png'});
  const dt = new DataTransfer(); dt.items.add(file);
  const oldIds = new Set(nodes.map((n) => n.id));
  const t = { nodeFrame:null, imageFrame:null, nodeId:null, timeout:false };
  performance.clearResourceTimings();
  const event0 = performance.now();
  window.dispatchEvent(new ClipboardEvent('paste', {clipboardData:dt, bubbles:true, cancelable:true}));
  await new Promise((resolve) => {
    const deadline = performance.now() + 60000;
    let nodeSeen = false, imageSeen = false, extra = 0;
    const step = () => {
      const now = performance.now();
      if (!nodeSeen) {
        const created = nodes.find((n) => !oldIds.has(n.id));
        if (created) {
          const el = world.querySelector('.image-node[data-id="' + CSS.escape(created.id) + '"]');
          if (el) { nodeSeen = true; t.nodeFrame = now; t.nodeId = created.id; }
        }
      }
      if (nodeSeen && !imageSeen) {
        const img = world.querySelector('.image-node[data-id="' + CSS.escape(t.nodeId) + '"] img.node-img');
        if (img && img.complete && img.naturalWidth > 0) { imageSeen = true; t.imageFrame = now; }
      }
      if (nodeSeen && imageSeen && ++extra >= 2) { resolve(); return; }
      if (now > deadline) { t.timeout = true; resolve(); return; }
      requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  });
  return { event0, t, counts: window.__prof.counts, events: window.__prof.events, nodeCount: nodes.length };
})()`;

function analyse(result) {
  const { event0, events } = result;
  const rel = events.map((e) => ({
    name: e.name,
    startRel: Math.round((e.start - event0) * 10) / 10,
    dur: Math.round(e.dur * 10) / 10,
  }));
  const byName = {};
  for (const item of rel) {
    const bucket = byName[item.name] || (byName[item.name] = { count: 0, sumMs: 0, maxMs: 0 });
    bucket.count += 1;
    bucket.sumMs = Math.round((bucket.sumMs + item.dur) * 10) / 10;
    bucket.maxMs = Math.max(bucket.maxMs, item.dur);
  }
  // render 期间的“自身”耗时：减去完全落在其中的已包装子调用。
  const renders = rel.filter((e) => e.name === 'render');
  const renderTree = renders.map((render) => {
    const start = event0 + render.startRel;
    const end = start + render.dur;
    const children = events
      .filter((e) => e.name !== 'render' && e.start >= start - 0.5 && e.end <= end + 0.5)
      .map((e) => ({ name: e.name, dur: Math.round(e.dur * 10) / 10 }));
    const childSum = children.reduce((sum, e) => sum + e.dur, 0);
    return {
      startRel: render.startRel,
      dur: render.dur,
      children,
      childSumMs: Math.round(childSum * 10) / 10,
      selfMs: Math.round((render.dur - childSum) * 10) / 10,
    };
  });
  return { byName, renders: renderTree, timeline: rel.filter((e) => e.dur >= 1) };
}

async function oneTrial(index, profile) {
  resetCanvas(KEY);
  const browser = await launchBrowser({ width: 1440, height: 900, profile });
  const { cdp } = browser;
  try {
    await cdp.send('Network.setCookie', { name: 'studio_session', value: state.session_token, url: state.base_url, path: '/' });
    const navAt = Date.now();
    await navigate(cdp, `${state.base_url}/static/smart-canvas.html?id=${state.canvases[KEY]}`);
    await waitFor(cdp, `typeof canvas!=='undefined' && canvas && canvas.id===${JSON.stringify(state.canvases[KEY])} && nodes.length===${EXPECT[KEY]} && document.readyState==='complete'`, 120000, 50);
    if (MODE === 'warm') {
      await waitFor(cdp, "(() => { const imgs=[...document.querySelectorAll('#world img')]; return imgs.length>0 && imgs.every(i => i.complete && i.naturalWidth>0); })()", 180000, 100);
      await waitFor(cdp, "typeof canvasDirty!=='undefined' && !canvasDirty && !canvasSyncInFlight", 30000, 100);
    }
    const readyMs = Date.now() - navAt;
    await evaluate(cdp, `window.__PASTE_B64=${JSON.stringify(PASTE_B64)}`);
    await evaluate(cdp, `(${wrapScript.toString()})()`);
    await sleep(300);
    await evaluate(cdp, 'window.__prof.events = []; window.__prof.counts = {};');
    const result = await evaluate(cdp, pasteScript(`profile-${MODE}-${KEY}-${index + 1}.png`));
    const analysed = analyse(result);
    return {
      trialId: `${TAG}-${index + 1}`,
      mode: MODE, canvas: KEY, index: index + 1,
      ok: !result.t.timeout && Boolean(result.t.nodeId),
      readyMs,
      pasteToNodeMs: Math.round((result.t.nodeFrame - result.event0) * 10) / 10,
      nodeToImageMs: Math.round((result.t.imageFrame - result.t.nodeFrame) * 10) / 10,
      nodeCount: result.nodeCount,
      counts: result.counts,
      ...analysed,
    };
  } finally {
    await closeBrowser(browser);
  }
}

async function main() {
  const out = [];
  let sharedProfile = null;
  if (MODE === 'warm') {
    // 暖缓存：先建一个配置，预热后复用。
    resetCanvas(KEY); // 上一次测量可能把新节点存进了画布，先回到基线，否节点数对不上
    sharedProfile = fs.mkdtempSync(path.join(WORKDIR, 'warm-profile-'));
    const warmBrowser = await launchBrowser({ width: 1440, height: 900, profile: sharedProfile });
    try {
      await warmBrowser.cdp.send('Network.setCookie', { name: 'studio_session', value: state.session_token, url: state.base_url, path: '/' });
      await navigate(warmBrowser.cdp, `${state.base_url}/static/smart-canvas.html?id=${state.canvases[KEY]}`);
      await waitFor(warmBrowser.cdp, `typeof canvas!=='undefined' && canvas && canvas.id===${JSON.stringify(state.canvases[KEY])} && nodes.length===${EXPECT[KEY]}`, 120000, 50);
      await waitFor(warmBrowser.cdp, "(() => { const imgs=[...document.querySelectorAll('#world img')]; return imgs.length>0 && imgs.every(i => i.complete && i.naturalWidth>0); })()", 180000, 100);
      await sleep(500);
      console.log('预热完成');
    } finally {
      // 保留 profile，但先关掉预热实例。
      await closeBrowser(warmBrowser, { keepProfile: true });
    }
  }
  for (let index = 0; index < N; index += 1) {
    const trial = await oneTrial(index, sharedProfile);
    out.push(trial);
    const render = trial.byName.render || { count: 0, sumMs: 0, maxMs: 0 };
    console.log(
      trial.trialId, 'ok=' + trial.ok,
      `paste->node=${trial.pasteToNodeMs}ms node->img=${trial.nodeToImageMs}ms`,
      `render×${render.count} 合计${render.sumMs}ms`,
      `uploadFiles=${trial.byName.uploadFiles?.sumMs ?? '-'}ms`,
      `append=${trial.byName.appendImagesToSmartNode?.sumMs ?? '-'}ms`,
      `pushUndo=${trial.byName.pushUndo?.sumMs ?? '-'}ms`,
      `createNode=${trial.byName.createNode?.sumMs ?? '-'}ms`,
      `bindEvents=${trial.byName.bindNodeEvents?.sumMs ?? '-'}ms`,
      `icons=${trial.byName['lucide.createIcons']?.sumMs ?? '-'}ms`,
      `minimap=${trial.byName.renderMinimap?.sumMs ?? '-'}ms`,
      `outline=${trial.byName.renderSmartOutline?.sumMs ?? '-'}ms`,
      `measure=${trial.byName.measureSmartNodeImages?.sumMs ?? '-'}ms`,
    );
    fs.writeFileSync(path.join(RESULTS_DIR, `${TAG}.json`), JSON.stringify({ tag: TAG, mode: MODE, canvas: KEY, trials: out }, null, 2));
  }
  if (sharedProfile) { try { fs.rmSync(sharedProfile, { recursive: true, force: true }); } catch (_) { /* ignore */ } }
  console.log('DONE', TAG, '->', path.join(RESULTS_DIR, `${TAG}.json`));
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
