import fs from 'node:fs';
import path from 'node:path';
import { launchBrowser, closeBrowser, evaluate, waitFor, navigate, sleep } from './cdp.mjs';

const args = process.argv.slice(2);
const arg = (name, fallback = '') => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 ? args[index + 1] : fallback;
};
const WORKDIR = path.resolve(arg('workdir', '.tmp/canvas-perf'));
const MODE = arg('mode', 'warm');
const KEY = arg('canvas', 'large');
const N = Number(arg('n', '3'));
const TAG = arg('tag', `p2-profile-${MODE}`);

const state = JSON.parse(fs.readFileSync(path.join(WORKDIR, 'server_state.json'), 'utf8'));
const BASELINE = path.join(WORKDIR, 'baselines');
const RESULTS_DIR = path.join(WORKDIR, 'results');
fs.mkdirSync(RESULTS_DIR, { recursive: true });
const B64 = fs.readFileSync(state.paste_source, 'base64');
const EXPECT = { empty: 0, download_empty: 1, large: 300, download_large: 300 };

function resetCanvas() {
  const dst = path.join(state.code, 'data', 'canvases', `${state.canvases[KEY]}.json`);
  const tmp = `${dst}.p2tmp`;
  fs.copyFileSync(path.join(BASELINE, `${KEY}.json`), tmp);
  for (let attempt = 0; attempt < 12; attempt += 1) {
    try { fs.renameSync(tmp, dst); return; } catch (_) { /* 服务端占用 */ }
    const until = Date.now() + 120;
    while (Date.now() < until) { /* 退避 */ }
  }
  throw new Error('无法重置画布');
}

const INSTRUMENT = () => {
  window.__p2 = { events: [], originalLoads: [], decodes: [] };
  const mark = (name, extra = {}) => window.__p2.events.push({ name, at: performance.now(), ...extra });
  // 1) 记录每一次原图尺寸探测（缺 natural_w/h 时才会发生）。
  if (typeof window.loadSmartOriginalImageDimensions === 'function') {
    const original = window.loadSmartOriginalImageDimensions;
    window.loadSmartOriginalImageDimensions = function wrapped(url) {
      window.__p2.originalLoads.push({ url: String(url || '').slice(0, 120), at: performance.now() });
      return original.apply(this, arguments);
    };
  }
  // 2) 记录 measureSmartNodeImages 的调用区间（它会遍历全板 img 并绑定回退）。
  if (typeof window.measureSmartNodeImages === 'function') {
    const original = window.measureSmartNodeImages;
    window.measureSmartNodeImages = function wrapped(...inner) {
      const start = performance.now();
      try { return original.apply(this, inner); } finally { mark('measureSmartNodeImages', { dur: performance.now() - start }); }
    };
  }
  // 3) 任何新插入的 img.node-img：记录设 src、load、decode 的时刻。
  new MutationObserver((mutations) => {
    for (const mutation of mutations) {
      for (const node of mutation.addedNodes) {
        if (node.nodeType !== 1) continue;
        const imgs = node.matches?.('img.node-img') ? [node] : [...(node.querySelectorAll?.('img.node-img') || [])];
        for (const img of imgs) {
          if (img.__p2Watched) continue;
          img.__p2Watched = true;
          const srcAt = performance.now();
          window.__p2.events.push({ name: 'img-created', at: srcAt, src: String(img.getAttribute('src') || '').slice(-80) });
          img.addEventListener('load', () => {
            const loadAt = performance.now();
            window.__p2.events.push({ name: 'img-load', at: loadAt, wait: loadAt - srcAt });
            img.decode?.().then(
              () => window.__p2.decodes.push({ at: performance.now(), ok: true }),
              () => window.__p2.decodes.push({ at: performance.now(), ok: false }),
            );
          }, { once: true });
        }
      }
    }
  }).observe(document.getElementById('world') || document.body, { childList: true, subtree: true });
  window.__p2Installed = true;
};

const RUN = `(async () => {
  const bytes = Uint8Array.from(atob(${JSON.stringify(B64)}), (c) => c.charCodeAt(0));
  const dt = new DataTransfer();
  dt.items.add(new File([bytes], 'p2.png', {type:'image/png'}));
  const oldIds = new Set(nodes.map((n) => n.id));
  const pro = window.__p2;
  pro.events = []; pro.originalLoads = []; pro.decodes = [];
  performance.setResourceTimingBufferSize(6000);
  performance.clearResourceTimings();
  const event0 = performance.now();
  const t = { nodeFrame:null, imageFrame:null, nodeId:null, timeout:false };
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
  const resources = performance.getEntriesByType('resource').filter((e) => e.startTime >= event0 - 5)
    .map((e) => ({ name: e.name, start: e.startTime - event0, requestStart: e.requestStart - event0,
      responseStart: e.responseStart - event0, responseEnd: e.responseEnd - event0, duration: e.duration,
      transferSize: e.transferSize, encodedBodySize: e.encodedBodySize, initiatorType: e.initiatorType }));
  const rel = pro.events.map((e) => ({ ...e, at: e.at - event0 }));
  const decodes = pro.decodes.map((d) => ({ ...d, at: d.at - event0 }));
  return {
    event0, t,
    events: rel,
    originalLoads: pro.originalLoads.map((o) => ({ ...o, at: o.at - event0 })),
    decodes,
    resources: resources.filter((r) => r.name.includes('/api/media-preview') || r.name.includes('/api/ai/upload')),
    nodeCount: nodes.length,
  };
})()`;

function analyse(result) {
  const { event0, t, events, resources, originalLoads, decodes } = result;
  const upload = resources.find((r) => r.name.includes('/api/ai/upload'));
  const previews = resources.filter((r) => r.name.includes('/api/media-preview'));
  const created = events.find((e) => e.name === 'img-created');
  const loaded = events.find((e) => e.name === 'img-load');
  const measure = events.find((e) => e.name === 'measureSmartNodeImages');
  const target = previews.find((r) => created && created.src && decodeURIComponent(r.name).includes(decodeURIComponent(created.src.split('url=')[1] || '')))
    || previews[0];
  return {
    nodeMs: Math.round((t.nodeFrame - event0) * 10) / 10,
    imageMs: Math.round((t.imageFrame - event0) * 10) / 10,
    nodeToImageMs: Math.round((t.nodeFrame - t.imageFrame + (t.imageFrame - t.nodeFrame)) * 10) / 10,
    imgCreatedMs: created ? Math.round(created.at * 10) / 10 : null,
    imgLoadMs: loaded ? Math.round(loaded.at * 10) / 10 : null,
    imgLoadWaitMs: loaded ? Math.round(loaded.wait * 10) / 10 : null,
    decodeMs: decodes.length ? Math.round((decodes[decodes.length - 1].at) * 10) / 10 : null,
    measureAtMs: measure ? Math.round(measure.at * 10) / 10 : null,
    measureDurMs: measure?.dur != null ? Math.round(measure.dur * 10) / 10 : null,
    preview: target ? {
      startMs: Math.round(target.start * 10) / 10,
      requestStartMs: Math.round(target.requestStart * 10) / 10,
      responseStartMs: Math.round(target.responseStart * 10) / 10,
      responseEndMs: Math.round(target.responseEnd * 10) / 10,
      queueMs: Math.round((target.requestStart - target.start) * 10) / 10,
      serverGapMs: Math.round((target.responseStart - target.requestStart) * 10) / 10,
      transferMs: Math.round((target.responseEnd - target.responseStart) * 10) / 10,
      encodedBytes: target.encodedBodySize,
    } : null,
    upload: upload ? { startMs: Math.round(upload.start * 10) / 10, responseEndMs: Math.round(upload.responseEnd * 10) / 10 } : null,
    extraOriginalLoads: originalLoads.length,
    originalLoadSamples: originalLoads.slice(0, 3),
    previewCount: previews.length,
  };
}

async function trial(index, profile) {
  resetCanvas();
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
    await evaluate(cdp, `(${INSTRUMENT.toString()})()`);
    await sleep(250);
    const result = await evaluate(cdp, RUN);
    return { trialId: `${TAG}-${index + 1}`, mode: MODE, index: index + 1, ok: !result.t.timeout, readyMs, ...analyse(result) };
  } finally {
    await closeBrowser(browser, { keepProfile: Boolean(profile) });
  }
}

async function main() {
  const trials = [];
  const file = path.join(RESULTS_DIR, `${TAG}.json`);
  const profile = MODE === 'warm' ? path.join(WORKDIR, `warm-profile-${KEY}`) : null;
  if (profile) fs.mkdirSync(profile, { recursive: true });
  for (let index = 0; index < N; index += 1) {
    const entry = await trial(index, profile);
    trials.push(entry);
    fs.writeFileSync(file, JSON.stringify({ tag: TAG, mode: MODE, canvas: KEY, trials }, null, 2));
    console.log(
      entry.trialId, `ok=${entry.ok}`,
      `node=${entry.nodeMs} img=${entry.imageMs}`,
      `create=${entry.imgCreatedMs} load=${entry.imgLoadMs} (wait ${entry.imgLoadWaitMs}) decode=${entry.decodeMs}`,
      `measure=${entry.measureAtMs}/${entry.measureDurMs}`,
      `preview queue=${entry.preview?.queueMs} srv=${entry.preview?.serverGapMs} xfer=${entry.preview?.transferMs} bytes=${entry.preview?.encodedBytes}`,
      `extraOrig=${entry.extraOriginalLoads} previews=${entry.previewCount}`,
    );
  }
  console.log('DONE', TAG, '->', file);
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
