import fs from 'node:fs';
import path from 'node:path';
import { launchBrowser, closeBrowser, evaluate, waitFor, navigate, sleep } from './cdp.mjs';

const args = process.argv.slice(2);
const arg = (name, fallback = '') => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 ? args[index + 1] : fallback;
};

const WORKDIR = path.resolve(arg('workdir', '.tmp/canvas-perf'));
const STATE_A = path.resolve(arg('a', path.join(WORKDIR, 'ab/base/server_state.json')));
const STATE_B = path.resolve(arg('b', path.join(WORKDIR, 'ab/exp/server_state.json')));
const MODE = arg('mode', 'warm');
const KEY = arg('canvas', 'large');
const N = Number(arg('n', '10'));
const TAG = arg('tag', `p1-ab-${MODE}`);

const ARMS = {
  base: { state: JSON.parse(fs.readFileSync(STATE_A, 'utf8')) },
  exp: { state: JSON.parse(fs.readFileSync(STATE_B, 'utf8')) },
};
for (const arm of Object.values(ARMS)) arm.code = arm.state.code;
const BASELINE = { base: path.join(WORKDIR, 'ab/base/baselines'), exp: path.join(WORKDIR, 'ab/exp/baselines') };
const EXPECT = { empty: 0, download_empty: 1, large: 300, download_large: 300 };
const RESULTS_DIR = path.join(WORKDIR, 'results');
fs.mkdirSync(RESULTS_DIR, { recursive: true });
const pasteB64 = Object.fromEntries(Object.entries(ARMS).map(([name, arm]) => [name, fs.readFileSync(arm.state.paste_source, 'base64')]));

function resetCanvas(armName) {
  const arm = ARMS[armName];
  const dst = path.join(arm.code, 'data', 'canvases', `${arm.state.canvases[KEY]}.json`);
  const tmp = `${dst}.abtmp`;
  fs.copyFileSync(path.join(BASELINE[armName], `${KEY}.json`), tmp);
  // 服务端可能正好在读写这张画布，Windows 下 rename 会短暂 EPERM，重试几次。
  let lastError = null;
  for (let attempt = 0; attempt < 12; attempt += 1) {
    try { fs.renameSync(tmp, dst); return; } catch (error) {
      lastError = error;
      const until = Date.now() + 150;
      while (Date.now() < until) { /* 短暂退避 */ }
    }
  }
  throw lastError;
}

const PASTE = (b64, filename) => `(async () => {
  const bytes = Uint8Array.from(atob(${JSON.stringify(b64)}), (c) => c.charCodeAt(0));
  const dt = new DataTransfer();
  dt.items.add(new File([bytes], ${JSON.stringify(filename)}, {type:'image/png'}));
  const oldIds = new Set(nodes.map((n) => n.id));
  const longTasks = []; let po = null;
  try { po = new PerformanceObserver((l) => { for (const e of l.getEntries()) longTasks.push({start:e.startTime, duration:e.duration}); }); po.observe({entryTypes:['longtask']}); } catch (e) {}
  performance.clearResourceTimings();
  const t = { nodeFrame:null, imageFrame:null, nodeId:null, timeout:false };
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
          if (el) { nodeSeen = true; t.nodeFrame = now; t.nodeId = created.id; t.nodeType = created.type; }
        }
      }
      if (nodeSeen && !imageSeen) {
        const img = world.querySelector('.image-node[data-id="' + CSS.escape(t.nodeId) + '"] img.node-img');
        if (img && img.complete && img.naturalWidth > 0 && img.getBoundingClientRect().width > 0) {
          imageSeen = true; t.imageFrame = now; t.priority = img.getAttribute('fetchpriority'); t.naturalWidth = img.naturalWidth;
        }
      }
      if (nodeSeen && imageSeen && ++extra >= 2) { resolve(); return; }
      if (now > deadline) { t.timeout = true; resolve(); return; }
      requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  });
  try { po && po.disconnect(); } catch (e) {}
  const resources = performance.getEntriesByType('resource').filter((e) => e.startTime >= event0 - 5);
  const upload = resources.find((e) => e.name.includes('/api/ai/upload') && !e.name.includes('upload-base64'));
  let uploadedUrl = '';
  try { uploadedUrl = new URL(world.querySelector('.image-node[data-id="' + CSS.escape(t.nodeId || '') + '"] img.node-img').src).searchParams.get('url') || ''; } catch (e) {}
  const preview = resources.find((e) => e.name.includes('/api/media-preview') && (!uploadedUrl || decodeURIComponent(e.name).includes(uploadedUrl)));
  const tasks = longTasks.filter((e) => e.start >= event0 - 1 && e.start <= Math.max(t.imageFrame ?? event0, event0));
  return {
    event0, t,
    upload: upload ? { start:e2(upload.start,event0), requestStart:e2(upload.requestStart,event0), responseEnd:e2(upload.responseEnd,event0) } : null,
    preview: preview ? { start:e2(preview.start,event0), requestStart:e2(preview.requestStart,event0), responseStart:e2(preview.responseStart,event0) } : null,
    longTaskSumMs: Math.round(tasks.reduce((s, e) => s + e.duration, 0) * 10) / 10,
    nodeCount: nodes.length,
    selectedId,
    storage: { hasBlob: false },
  };
  function e2(value, origin) { return Math.round((value - origin) * 10) / 10; }
})()`;

const ALL_IMAGES = "(() => { const imgs=[...document.querySelectorAll('#world img')]; return imgs.length>0 && imgs.every(i => i.complete && i.naturalWidth>0); })()";

async function preparePage(cdp, arm, mode) {
  const state = ARMS[arm].state;
  await navigate(cdp, `${state.base_url}/static/smart-canvas.html?id=${state.canvases[KEY]}`);
  await waitFor(cdp, `typeof canvas!=='undefined' && canvas && canvas.id===${JSON.stringify(state.canvases[KEY])} && nodes.length===${EXPECT[KEY]} && document.readyState==='complete'`, 120000, 50);
  if (mode === 'warm') {
    await waitFor(cdp, ALL_IMAGES, 180000, 100);
    await waitFor(cdp, "typeof canvasDirty!=='undefined' && !canvasDirty && !canvasSyncInFlight", 30000, 100);
  }
}

async function runTrial(arm, mode, round, browser, profile = null) {
  const state = ARMS[arm].state;
  resetCanvas(arm);
  let own = false;
  let ctx = browser;
  const previewPriorities = [];
  try {
    if (!ctx) { ctx = await launchBrowser({ width: 1440, height: 900, profile }); own = true; }
    await ctx.cdp.send('Network.setCookie', { name: 'studio_session', value: state.session_token, url: state.base_url, path: '/' });
    const net = { active: new Set(), previews: [], exceptions: 0 };
    ctx.cdp.on('Network.requestWillBeSent', (p) => {
      if (p.request.url.includes('/api/media-preview')) {
        net.active.add(p.requestId);
        net.previews.push({ at: Date.now(), priority: p.request.initialPriority || null });
      }
    });
    ctx.cdp.on('Network.loadingFinished', (p) => net.active.delete(p.requestId));
    ctx.cdp.on('Runtime.exceptionThrown', () => { net.exceptions += 1; });
    await preparePage(ctx.cdp, arm, mode);
    const activeAtStart = net.active.size;
    net.previews = [];
    const startedAt = Date.now();
    const result = await evaluate(ctx.cdp, PASTE(pasteB64[arm], `ab-${arm}-${round + 1}.png`));
    const previews = net.previews.filter((p) => p.at >= startedAt);
    previewPriorities.push(...previews.map((p) => p.priority));
    await sleep(200);
    return {
      arm, mode, round: round + 1,
      ok: !result.t.timeout && Boolean(result.t.nodeId) && result.nodeCount === EXPECT[KEY] + 1,
      pasteToNodeMs: Math.round((result.t.nodeFrame - result.event0) * 10) / 10,
      nodeToImageMs: Math.round((result.t.imageFrame - result.t.nodeFrame) * 10) / 10,
      pasteToImageMs: Math.round((result.t.imageFrame - result.event0) * 10) / 10,
      upload: result.upload, preview: result.preview,
      previewQueueMs: result.preview ? Math.round((result.preview.requestStart - result.preview.start) * 10) / 10 : null,
      previewCountAfterStart: previews.length,
      previewPriorities: [...new Set(previewPriorities)],
      imgFetchPriority: result.t.priority, nodeType: result.t.nodeType,
      naturalWidth: result.t.naturalWidth, nodeCount: result.nodeCount, selectedId: result.selectedId,
      previewsActiveAtStart: activeAtStart,
      longTaskSumMs: result.longTaskSumMs, browserErrors: net.exceptions,
    };
  } finally {
    if (own && ctx) await closeBrowser(ctx, { keepProfile: Boolean(profile) });
  }
}

async function main() {
  const trials = [];
  const file = path.join(RESULTS_DIR, `${TAG}.json`);
  const save = () => fs.writeFileSync(file, JSON.stringify({ tag: TAG, mode: MODE, canvas: KEY, trials }, null, 2));
  const profiles = {};
  if (MODE === 'warm') {
    for (const arm of ['base', 'exp']) {
      // 每个对照臂一个持久配置：每轮新开浏览器，磁盘缓存仍在，避免两条页面互相抢 CPU。
      profiles[arm] = path.join(WORKDIR, 'ab', `${arm}-profile`);
      fs.mkdirSync(profiles[arm], { recursive: true });
      const warmup = await runTrial(arm, 'warm', 0, null, profiles[arm]);
      console.log('预热完成', arm, 'paste->node=', warmup.pasteToNodeMs);
    }
  }
  for (let round = 0; round < N; round += 1) {
    const order = round % 2 === 0 ? ['base', 'exp'] : ['exp', 'base'];
    for (const arm of order) {
      const trial = await runTrial(arm, MODE, round, null, profiles[arm]);
      trials.push(trial);
      save();
      console.log(
        `${trial.arm} round=${trial.round} ok=${trial.ok} paste->node=${trial.pasteToNodeMs} node->img=${trial.nodeToImageMs}`,
        `uploadEnd=${trial.upload?.responseEnd ?? '-'} queue=${trial.previewQueueMs ?? '-'}`,
        `activeAtStart=${trial.previewsActiveAtStart}`,
        `prio=${JSON.stringify(trial.previewPriorities)} imgPrio=${trial.imgFetchPriority} long=${trial.longTaskSumMs}`,
      );
    }
  }
  save();
  console.log('DONE', TAG, '->', file);
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
