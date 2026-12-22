import fs from 'node:fs';
import path from 'node:path';
import { launchBrowser, closeBrowser, evaluate, waitFor, navigate, screenshot, sleep } from './cdp.mjs';

const args = process.argv.slice(2);
function arg(name, fallback = '') {
  const index = args.indexOf(`--${name}`);
  return index >= 0 ? args[index + 1] : fallback;
}
const flag = (name) => args.includes(`--${name}`);

const WORKDIR = path.resolve(arg('workdir', '.tmp/canvas-perf'));
const TAG = arg('tag', 'run');
const GROUPS = arg('groups', process.env.PERF_GROUPS || 'fresh/paste/empty').split(',').filter(Boolean);
const N = Number(arg('n', process.env.PERF_N || '1'));
const SCREENCAST = !flag('noscreencast');
const INIT = flag('init-baselines');

const state = JSON.parse(fs.readFileSync(path.join(WORKDIR, 'server_state.json'), 'utf8'));
const RESULTS_DIR = path.join(WORKDIR, 'results');
const FRAMES_DIR = path.join(WORKDIR, 'frames');
const DOWNLOADS_DIR = path.join(WORKDIR, 'downloads');
const BASELINE_DIR = path.join(WORKDIR, 'baselines');
for (const dir of [RESULTS_DIR, FRAMES_DIR, DOWNLOADS_DIR, BASELINE_DIR]) fs.mkdirSync(dir, { recursive: true });

const RESULT_FILE = path.join(RESULTS_DIR, `${TAG}.json`);
const raw = fs.existsSync(RESULT_FILE)
  ? JSON.parse(fs.readFileSync(RESULT_FILE, 'utf8'))
  : {
      meta: {
        tag: TAG,
        startedAt: new Date().toISOString(),
        sourceCommit: state.source_commit,
        screencast: SCREENCAST,
        groups: {},
      },
      trials: [],
    };
for (const group of GROUPS) raw.meta.groups[group] = (raw.meta.groups[group] || 0) + N;

const EXPECT = { empty: 0, download_empty: 1, large: 300, download_large: 300 };
const PASTE_B64 = fs.readFileSync(state.paste_source).toString('base64');
const SOURCE_BYTES = fs.statSync(state.paste_source).size;

function save() { fs.writeFileSync(RESULT_FILE, JSON.stringify(raw, null, 2)); }
const round = (value) => (value == null ? null : Math.round(value * 10) / 10);
const diff = (a, b) => (a == null || b == null ? null : round(a - b));

function resetCanvas(key) {
  const dst = path.join(state.code, 'data', 'canvases', `${state.canvases[key]}.json`);
  const src = path.join(BASELINE_DIR, `${key}.json`);
  const tmp = `${dst}.perftmp`;
  fs.copyFileSync(src, tmp);
  fs.renameSync(tmp, dst);
}

function attachNetwork(cdp, net) {
  cdp.on('Network.requestWillBeSent', (p) => {
    const url = p.request.url;
    if (typeof p.wallTime === 'number' && typeof p.timestamp === 'number') {
      net.clockSamples.push([p.timestamp, p.wallTime]);
    }
    if (url.includes('/api/media-preview')) {
      net.activePreview.set(p.requestId, url);
      net.previewRequests.push({ at: Date.now(), url });
      net.previewStartedTotal += 1;
    }
    if (url.split('?')[0].endsWith('/operations')) {
      net.opsRequests.push({ at: Date.now(), bytes: p.request.postData?.length || 0 });
    }
  });
  cdp.on('Network.loadingFinished', (p) => net.activePreview.delete(p.requestId));
  cdp.on('Network.loadingFailed', (p) => {
    net.activePreview.delete(p.requestId);
    net.failed.push({ errorText: p.errorText, type: p.type });
  });
  cdp.on('Runtime.exceptionThrown', (p) => {
    net.exceptions.push(p.exceptionDetails?.exception?.description || p.exceptionDetails?.text || 'exception');
  });
}

async function newContext({ profile, keepProfile, variantKey = 'unknown' } = {}) {
  const browser = await launchBrowser({ width: 1440, height: 900, profile });
  const net = {
    activePreview: new Map(), previewRequests: [], previewStartedTotal: 0,
    opsRequests: [], failed: [], exceptions: [], clockSamples: [],
  };
  const downloads = { events: [] };
  await browser.cdp.send('Network.setCookie', {
    name: 'studio_session', value: state.session_token, url: state.base_url, path: '/',
  });
  attachNetwork(browser.cdp, net);
  browser.cdp.on('Browser.downloadWillBegin', (p) => downloads.events.push({ kind: 'willBegin', epoch: Date.now(), ...p }));
  browser.cdp.on('Browser.downloadProgress', (p) => downloads.events.push({ kind: 'progress', epoch: Date.now(), ...p }));
  return { ...browser, net, downloads, keepProfile, variantKey };
}

function resetNet(net) {
  net.activePreview.clear();
  net.previewRequests = [];
  net.previewStartedTotal = 0;
  net.opsRequests = [];
  net.failed = [];
  net.exceptions = [];
  net.clockSamples = [];
}

async function waitInteractive(cdp, key) {
  const id = state.canvases[key];
  const expected = EXPECT[key];
  await waitFor(
    cdp,
    `typeof canvas!=='undefined' && canvas && canvas.id===${JSON.stringify(id)} && nodes.length===${expected}` +
      ` && document.querySelectorAll('#world .image-node').length===${expected} && document.readyState==='complete'`,
    120000,
    50,
  );
}

async function waitAllImages(cdp, timeout = 180000) {
  await waitFor(
    cdp,
    "(() => { const imgs=[...document.querySelectorAll('#world img')]; return imgs.every(i => i.complete && i.naturalWidth>0); })()",
    timeout,
    100,
  );
}

async function waitPreviewIdle(net, timeout = 180000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (net.activePreview.size === 0) return;
    await sleep(50);
  }
  throw new Error(`预览请求未结束: ${net.activePreview.size}`);
}

async function waitSaveIdle(cdp, timeout = 30000) {
  await waitFor(cdp, "typeof canvasDirty!=='undefined' && !canvasDirty && !canvasSyncInFlight", timeout, 100);
  await sleep(120);
}

// ---------- 画面序列 ----------
async function startScreencast(cdp) {
  const frames = [];
  if (!SCREENCAST) return frames;
  cdp.on('Page.screencastFrame', (p) => {
    if (frames.length < 1200) frames.push({ data: p.data, timestamp: p.metadata?.timestamp ?? null });
    cdp.send('Page.screencastFrameAck', { sessionId: p.sessionId }).catch(() => {});
  });
  await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 72, maxWidth: 1440, maxHeight: 900, everyNthFrame: 1 });
  return frames;
}
async function stopScreencast(cdp) {
  if (!SCREENCAST) return;
  try { await cdp.send('Page.stopScreencast'); } catch (_) { /* ignore */ }
}

function writeFrames(trialId, frames, meta) {
  if (!SCREENCAST || !frames.length) return { frameCount: 0 };
  const dir = path.join(FRAMES_DIR, trialId);
  fs.mkdirSync(dir, { recursive: true });
  const list = [];
  frames.forEach((frame, index) => {
    const name = `f${String(index).padStart(5, '0')}.jpg`;
    fs.writeFileSync(path.join(dir, name), Buffer.from(frame.data, 'base64'));
    list.push({ file: name, timestamp: frame.timestamp });
  });
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({ ...meta, frames: list }, null, 2));
  return { frameCount: list.length };
}

function clockOffset(clockSamples) {
  if (!clockSamples.length) return null;
  const offsets = clockSamples.map(([timestamp, wallTime]) => wallTime - timestamp).sort((a, b) => a - b);
  return offsets[Math.floor(offsets.length / 2)];
}

// ---------- 粘贴 ----------
const PASTE_EXPR = (filename) => `(async () => {
  performance.setResourceTimingBufferSize(6000);
  const bytes = Uint8Array.from(atob(window.__PERF_PASTE_B64), c => c.charCodeAt(0));
  const file = new File([bytes], ${JSON.stringify(filename)}, {type:'image/png'});
  const dt = new DataTransfer(); dt.items.add(file);
  const longTasks = []; let po = null;
  try {
    po = new PerformanceObserver(list => { for (const e of list.getEntries()) longTasks.push({start:e.startTime, duration:e.duration}); });
    po.observe({entryTypes:['longtask']});
  } catch(e) {}
  const oldIds = new Set(nodes.map(n => n.id));
  const t = { nodeDom:null, nodeFrame:null, imageComplete:null, imageFrame:null, nodeId:null, timeout:false };
  performance.clearResourceTimings();
  const event0 = performance.now();
  t.event0 = event0;
  window.dispatchEvent(new ClipboardEvent('paste', {clipboardData:dt, bubbles:true, cancelable:true}));
  await new Promise(resolve => {
    const deadline = performance.now() + 60000;
    let nodeSeen = false, imageSeen = false, extra = 0;
    const step = () => {
      const now = performance.now();
      if(!nodeSeen){
        const created = nodes.find(n => !oldIds.has(n.id));
        if(created){
          const el = world.querySelector('.image-node[data-id="' + CSS.escape(created.id) + '"]');
          if(el){ nodeSeen = true; t.nodeDom = now; t.nodeId = created.id; t.nodeType = created.type; }
        }
      }
      if(nodeSeen && !imageSeen){
        const img = world.querySelector('.image-node[data-id="' + CSS.escape(t.nodeId) + '"] img.node-img');
        if(img && img.complete && img.naturalWidth > 0 && img.getBoundingClientRect().width > 0){
          imageSeen = true; t.imageComplete = now;
          t.src = img.currentSrc || img.src;
          t.naturalWidth = img.naturalWidth; t.naturalHeight = img.naturalHeight;
          t.fetchPriority = img.getAttribute('fetchpriority');
        }
      }
      if(nodeSeen && t.nodeFrame == null) t.nodeFrame = now;
      if(nodeSeen && imageSeen && t.imageFrame == null) t.imageFrame = now;
      if(nodeSeen && imageSeen){ if(++extra >= 2){ resolve(); return; } }
      if(now > deadline){ t.timeout = true; resolve(); return; }
      requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  });
  const resources = performance.getEntriesByType('resource').filter(e => e.startTime >= event0 - 5)
    .map(e => ({ name:e.name, initiatorType:e.initiatorType, start:e.startTime-event0, requestStart:e.requestStart-event0,
                 responseStart:e.responseStart-event0, responseEnd:e.responseEnd-event0, duration:e.duration,
                 transferSize:e.transferSize, encodedBodySize:e.encodedBodySize }));
  const upload = resources.find(r => r.name.includes('/api/ai/upload') && !r.name.includes('upload-base64'));
  let uploadedUrl = '';
  try { uploadedUrl = new URL(t.src).searchParams.get('url') || ''; } catch(e) {}
  const preview = resources.find(r => r.name.includes('/api/media-preview') && (!uploadedUrl || decodeURIComponent(r.name).includes(uploadedUrl)));
  try { po && po.disconnect(); } catch(e) {}
  const el = world.querySelector('.image-node[data-id="' + CSS.escape(t.nodeId || '') + '"]');
  const rect = el ? el.getBoundingClientRect() : null;
  return {
    t, event0, upload, preview, longTasks,
    node: nodes.find(n => n.id === t.nodeId),
    rect: rect ? {x:rect.x, y:rect.y, width:rect.width, height:rect.height} : null,
    dpr: window.devicePixelRatio,
    timeOrigin: performance.timeOrigin,
    state: { nodeCount: nodes.length, selectedId, canvasDirty, editRev: canvasEditRev },
    recentResources: resources.filter(r => r.name.includes('/api/ai/upload') || r.name.includes('/api/media-preview')
      || r.name.split('?')[0].endsWith('/operations')).slice(0, 30),
  };
})()`;

const ALL_DONE = (boxes) =>
  `(() => { const imgs=[...document.querySelectorAll('#world img')]; return imgs.length>0 && imgs.every(i => i.complete && i.naturalWidth>0); })()`;

async function pasteTrial(ctx, mode, key, index) {
  const { cdp, net } = ctx;
  resetCanvas(key);
  resetNet(net);
  const navAt = Date.now();
  await navigate(cdp, `${state.base_url}/static/smart-canvas.html?id=${state.canvases[key]}`);
  await waitInteractive(cdp, key);
  const interactiveMs = Date.now() - navAt;
  let imagesReadyMs = null;
  if (mode === 'warm') {
    await waitAllImages(cdp);
    await waitPreviewIdle(net);
    imagesReadyMs = Date.now() - navAt;
    await waitSaveIdle(cdp);
  }
  await evaluate(cdp, `window.__PERF_PASTE_B64=${JSON.stringify(PASTE_B64)}`);
  const frames = await startScreencast(cdp);
  await sleep(450);
  const activeAtStart = net.activePreview.size;
  const previewsBefore = net.previewStartedTotal;
  const opsBefore = net.opsRequests.length;
  const trialId = `${TAG}-${ctx.variantKey}-${mode}-${key}-${index + 1}`;
  const res = await evaluate(cdp, PASTE_EXPR(`${trialId}.png`));
  const elapsedWall = Date.now();
  await sleep(120);
  await stopScreencast(cdp);
  const t = res.t;
  const longTasks = (res.longTasks || [])
    .filter((e) => e.start >= res.event0 - 1 && e.start <= Math.max(t.imageFrame ?? res.event0, res.event0))
    .map((e) => ({ startMs: round(e.start - res.event0), durationMs: round(e.duration) }));
  const frameInfo = writeFrames(trialId, frames, {
    trialId, kind: 'paste', mode, canvas: key,
    event0Perf: res.event0,
    nodeFramePerf: t.nodeFrame, imageFramePerf: t.imageFrame,
    timeOrigin: res.timeOrigin, rect: res.rect, dpr: res.dpr,
    clockOffset: clockOffset(net.clockSamples),
  });
  await waitSaveIdle(cdp).catch(() => {});
  if (index === 0) await screenshot(cdp, path.join(RESULTS_DIR, `${trialId}.png`)).catch(() => {});
  return {
    trialId, type: 'paste', mode, canvas: key, index: index + 1,
    ok: !t.timeout && Boolean(t.nodeId) && t.imageFrame != null && res.state.nodeCount === EXPECT[key] + 1,
    navInteractiveMs: interactiveMs, imagesReadyMs,
    previewsActiveAtStart: activeAtStart,
    previewRequestsAfterStart: net.previewStartedTotal - previewsBefore,
    opsAfterStart: net.opsRequests.length - opsBefore,
    pasteToNodeMs: diff(t.nodeFrame, res.event0),
    pasteToImageMs: diff(t.imageFrame, res.event0),
    nodeToImageMs: diff(t.imageFrame, t.nodeFrame),
    upload: res.upload ? {
      startMs: round(res.upload.start), requestStartMs: round(res.upload.requestStart),
      responseStartMs: round(res.upload.responseStart), responseEndMs: round(res.upload.responseEnd),
      durationMs: round(res.upload.duration),
    } : null,
    preview: res.preview ? {
      startMs: round(res.preview.start), requestStartMs: round(res.preview.requestStart),
      responseStartMs: round(res.preview.responseStart), responseEndMs: round(res.preview.responseEnd),
      durationMs: round(res.preview.duration),
    } : null,
    previewQueueMs: res.preview ? diff(res.preview.requestStart, res.preview.start) : null,
    previewServerGapMs: res.preview ? diff(res.preview.responseStart, res.preview.requestStart) : null,
    longTasks, longTaskSumMs: round(longTasks.reduce((sum, e) => sum + e.durationMs, 0)),
    nodeType: t.nodeType, naturalWidth: t.naturalWidth, naturalHeight: t.naturalHeight,
    fetchPriority: t.fetchPriority, nodeCountAfter: res.state.nodeCount,
    elapsedWallMs: elapsedWall - navAt, frames: frameInfo.frameCount,
    clockOffset: clockOffset(net.clockSamples),
    browserErrors: net.exceptions.length, failedRequests: net.failed.length,
  };
}

// ---------- 下载 ----------
async function openPreview(cdp, nodeId) {
  await evaluate(cdp, `(() => {
    window.__perfClick = null;
    if(!window.__perfClickHooked){ window.__perfClickHooked = true;
      document.addEventListener('click', e => { if(e.target.closest?.('#previewDownloadBtn')) window.__perfClick = Date.now(); }, true);
    }
    openImagePreviewSmart(${JSON.stringify(nodeId)}, 0);
  })()`);
  await waitFor(
    cdp,
    `imageEditMode==='preview' && document.getElementById('imageEditModal')?.classList.contains('open')` +
      ` && (()=>{const i=document.querySelector('#previewStage img'); return i && i.complete && i.naturalWidth>0 && i.getBoundingClientRect().width>0;})()`,
    30000, 50,
  );
  await sleep(180);
}

async function downloadTrial(ctx, mode, key, index) {
  const { cdp, net, downloads } = ctx;
  resetCanvas(key);
  resetNet(net);
  const target = key === 'download_empty' ? 'dl-target' : 'syn-node-000';
  const navAt = Date.now();
  await navigate(cdp, `${state.base_url}/static/smart-canvas.html?id=${state.canvases[key]}`);
  await waitInteractive(cdp, key);
  const interactiveMs = Date.now() - navAt;
  let imagesReadyMs = null;
  if (mode === 'warm') {
    await waitAllImages(cdp);
    await waitPreviewIdle(net);
    imagesReadyMs = Date.now() - navAt;
    await waitSaveIdle(cdp);
  } else {
    await waitFor(
      cdp,
      `(() => { const el=document.querySelector('#world .image-node[data-id="${target}"] img.node-img'); return el && el.complete && el.naturalWidth>0 && el.getBoundingClientRect().width>0; })()`,
      30000, 50,
    );
  }
  await openPreview(cdp, target);
  const trialId = `${TAG}-${ctx.variantKey}-${mode}-${key}-${index + 1}`;
  const dlDir = path.join(DOWNLOADS_DIR, trialId);
  fs.rmSync(dlDir, { recursive: true, force: true });
  fs.mkdirSync(dlDir, { recursive: true });
  await cdp.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: dlDir, eventsEnabled: true });
  downloads.events = [];
  const activeAtClick = net.activePreview.size;
  const frames = await startScreencast(cdp);
  await evaluate(cdp, 'window.__perfClick=null;');
  await evaluate(cdp, "document.getElementById('previewDownloadBtn').click()", false);
  const deadline = Date.now() + 30000;
  let done = null;
  while (Date.now() < deadline) {
    done = downloads.events.find((e) => e.kind === 'progress' && (e.state === 'completed' || e.state === 'canceled'));
    if (done) break;
    await sleep(20);
  }
  await sleep(120);
  await stopScreencast(cdp);
  const clickEpoch = await evaluate(cdp, 'window.__perfClick');
  const events = downloads.events.map((e) => ({
    kind: e.kind, state: e.state || null,
    receivedBytes: e.receivedBytes ?? null, totalBytes: e.totalBytes ?? null,
    dtMs: clickEpoch ? e.epoch - clickEpoch : null,
  }));
  const firstBytes = events.find((e) => e.kind === 'progress' && (e.receivedBytes || 0) > 0);
  const completed = events.find((e) => e.kind === 'progress' && e.state === 'completed');
  const willBegin = events.find((e) => e.kind === 'willBegin');
  const files = fs.readdirSync(dlDir);
  const sizes = files.map((name) => fs.statSync(path.join(dlDir, name)).size);
  writeFrames(trialId, frames, { trialId, kind: 'download', mode, canvas: key, clickEpoch });
  if (index === 0) await screenshot(cdp, path.join(RESULTS_DIR, `${trialId}.png`)).catch(() => {});
  return {
    trialId, type: 'download', mode, canvas: key, index: index + 1,
    ok: Boolean(done && done.state === 'completed' && sizes.length === 1 && sizes[0] === SOURCE_BYTES),
    target, navInteractiveMs: interactiveMs, imagesReadyMs,
    previewsActiveAtClick: activeAtClick,
    clickToWillBeginMs: willBegin ? willBegin.dtMs : null,
    // 近似值：这是下载进度事件，不是网络首字节。
    clickToFirstProgressBytesMs: firstBytes ? firstBytes.dtMs : null,
    clickToCompletedMs: completed ? completed.dtMs : null,
    downloadedBytes: sizes[0] ?? 0,
    fileName: files[0] ?? null,
    frames: frames.length,
    browserErrors: net.exceptions.length, failedRequests: net.failed.length,
  };
}

// ---------- 基线归一化 ----------
async function initBaselines() {
  for (const key of Object.keys(EXPECT)) {
    const ctx = await newContext({ variantKey: 'init' });
    try {
      const navAt = Date.now();
      await navigate(ctx.cdp, `${state.base_url}/static/smart-canvas.html?id=${state.canvases[key]}`);
      await waitInteractive(ctx.cdp, key);
      if (EXPECT[key] > 0) await waitAllImages(ctx.cdp).catch(() => {});
      await waitSaveIdle(ctx.cdp).catch(() => {});
      await sleep(300);
      const src = path.join(state.code, 'data', 'canvases', `${state.canvases[key]}.json`);
      fs.copyFileSync(src, path.join(BASELINE_DIR, `${key}.json`));
      console.log('BASELINE', key, 'loaded', Date.now() - navAt, 'ms', fs.statSync(src).size, 'bytes');
    } finally {
      await closeBrowser(ctx);
    }
  }
  return true;
}

// ---------- 运行 ----------
async function runGroup(mode, type, key, samples) {
  if (mode === 'warm') {
    resetCanvas(key);
    const ctx = await newContext({ variantKey: 'warm' });
    try {
      const navAt = Date.now();
      await navigate(ctx.cdp, `${state.base_url}/static/smart-canvas.html?id=${state.canvases[key]}`);
      await waitInteractive(ctx.cdp, key);
      await waitAllImages(ctx.cdp);
      await waitPreviewIdle(ctx.net);
      const warmMs = Date.now() - navAt;
      await waitSaveIdle(ctx.cdp);
      if (type === 'download') {
        await openPreview(ctx.cdp, key === 'download_empty' ? 'dl-target' : 'syn-node-000');
        await sleep(150);
      }
      raw.meta.warmup = raw.meta.warmup || {};
      raw.meta.warmup[`${key}:${type}`] = warmMs;
      console.log('WARM', key, type, warmMs, 'ms');
      for (let i = 0; i < samples; i += 1) {
        const started = Date.now();
        let entry;
        try {
          entry = type === 'paste' ? await pasteTrial(ctx, mode, key, i) : await downloadTrial(ctx, mode, key, i);
        } catch (error) {
          entry = { trialId: `${TAG}-warm-${key}-${i + 1}`, type, mode, canvas: key, index: i + 1, ok: false, error: String(error.stack || error) };
        }
        raw.trials.push(entry); save(); report(entry, Date.now() - started);
      }
    } finally {
      await closeBrowser(ctx);
    }
    return;
  }
  for (let i = 0; i < samples; i += 1) {
    const variantKey = 'fresh';
    const ctx = await newContext({ variantKey });
    const started = Date.now();
    let entry;
    try {
      entry = type === 'paste' ? await pasteTrial(ctx, mode, key, i) : await downloadTrial(ctx, mode, key, i);
    } catch (error) {
      entry = { trialId: `${TAG}-fresh-${key}-${i + 1}`, type, mode, canvas: key, index: i + 1, ok: false, error: String(error.stack || error) };
    }
    try { await closeBrowser(ctx); } catch (_) { /* ignore */ }
    raw.trials.push(entry); save(); report(entry, Date.now() - started);
  }
}

function report(entry, wallMs) {
  const head = `${entry.trialId} ok=${entry.ok}`;
  if (entry.error) { console.log(head, 'ERROR', entry.error.split('\n')[0]); return; }
  const body = entry.type === 'paste'
    ? `paste->node=${entry.pasteToNodeMs ?? '-'} node->img=${entry.nodeToImageMs ?? '-'} paste->img=${entry.pasteToImageMs ?? '-'}` +
      ` uploadEnd=${entry.upload?.responseEndMs ?? '-'} queue=${entry.previewQueueMs ?? '-'} long=${entry.longTaskSumMs} frames=${entry.frames}`
    : `willBegin=${entry.clickToWillBeginMs ?? '-'} firstProgressBytes=${entry.clickToFirstProgressBytesMs ?? '-'} done=${entry.clickToCompletedMs ?? '-'} bytes=${entry.downloadedBytes}`;
  console.log(head, body, `wall=${wallMs}ms`);
}

async function main() {
  if (INIT) { await initBaselines(); return; }
  for (const group of GROUPS) {
    const [mode, type, key] = group.split('/');
    if (!(key in EXPECT)) throw new Error(`未知画布: ${key}`);
    console.log('GROUP', group, 'n=', N, 'screencast=', SCREENCAST);
    await runGroup(mode, type, key, N);
  }
  raw.meta.finishedAt = new Date().toISOString();
  save();
  const failed = raw.trials.filter((t) => t.error || !t.ok).length;
  console.log('DONE', TAG, 'trials', raw.trials.length, 'failed', failed, '->', RESULT_FILE);
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
