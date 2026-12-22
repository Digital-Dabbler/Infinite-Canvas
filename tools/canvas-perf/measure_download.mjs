import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import crypto from 'node:crypto';
import { launchBrowser, closeBrowser, evaluate, waitFor, navigate, sleep } from './cdp.mjs';

const args = process.argv.slice(2);
const arg = (name, fallback = '') => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 ? args[index + 1] : fallback;
};
const WORKDIR = path.resolve(arg('workdir', '.tmp/canvas-perf'));
const MODE = arg('mode', 'warm');
const KEY = arg('canvas', 'download_large');
const N = Number(arg('n', '5'));
const TAG = arg('tag', `p3-download-${MODE}-${KEY}`);

const state = JSON.parse(fs.readFileSync(path.join(WORKDIR, 'server_state.json'), 'utf8'));
const BASELINE = path.join(WORKDIR, 'baselines');
const RESULTS_DIR = path.join(WORKDIR, 'results');
const DOWNLOADS = path.join(WORKDIR, 'downloads');
for (const dir of [RESULTS_DIR, DOWNLOADS]) fs.mkdirSync(dir, { recursive: true });
const EXPECT = { empty: 0, download_empty: 1, large: 300, download_large: 300 };
const SOURCE_BYTES = fs.statSync(state.paste_source).size;
const SOURCE_HASH = crypto.createHash('sha256').update(fs.readFileSync(state.paste_source)).digest('hex');

const upstream = new URL(state.base_url);
let records = [];
let currentTag = '';

function makeProxy() {
  const server = http.createServer((req, res) => {
    const startedAt = Date.now();
    const options = {
      host: upstream.hostname,
      port: upstream.port,
      method: req.method,
      path: req.url,
      headers: { ...req.headers, host: upstream.host },
    };
    const record = { tag: currentTag, path: req.url.split('?')[0], method: req.method, startedAt };
    const upstreamReq = http.request(options, (upstreamRes) => {
      record.headersAt = Date.now();
      record.status = upstreamRes.statusCode;
      res.writeHead(upstreamRes.statusCode, upstreamRes.headers);
      let bytes = 0;
      upstreamRes.on('data', (chunk) => {
        if (record.firstChunkAt == null) record.firstChunkAt = Date.now();
        bytes += chunk.length;
        res.write(chunk);
      });
      upstreamRes.on('end', () => {
        record.endAt = Date.now();
        record.bytes = bytes;
        records.push(record);
        res.end();
      });
      upstreamRes.on('error', () => { record.error = 'upstream-stream'; records.push(record); res.end(); });
    });
    upstreamReq.on('error', (error) => {
      record.error = String(error.message || error);
      records.push(record);
      if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain' });
      res.end('proxy error');
    });
    req.on('error', () => { /* 客户端取消 */ });
    req.pipe(upstreamReq);
  });
  server.on('upgrade', (req, socket, head) => {
    const upstreamSocket = net.connect(Number(upstream.port), upstream.hostname, () => {
      upstreamSocket.write(`${req.method} ${req.url} HTTP/1.1\r\n${Object.entries(req.headers).map(([k, v]) => `${k}: ${v}`).join('\r\n')}\r\n\r\n`);
      if (head && head.length) upstreamSocket.write(head);
      socket.pipe(upstreamSocket);
      upstreamSocket.pipe(socket);
    });
    upstreamSocket.on('error', () => socket.destroy());
    socket.on('error', () => upstreamSocket.destroy());
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

function resetCanvas() {
  const dst = path.join(state.code, 'data', 'canvases', `${state.canvases[KEY]}.json`);
  const tmp = `${dst}.p3tmp`;
  fs.copyFileSync(path.join(BASELINE, `${KEY}.json`), tmp);
  for (let attempt = 0; attempt < 12; attempt += 1) {
    try { fs.renameSync(tmp, dst); return; } catch (_) { /* 服务端占用 */ }
    const until = Date.now() + 120;
    while (Date.now() < until) { /* 退避 */ }
  }
  throw new Error('无法重置画布');
}

const ALL_IMAGES = "(() => { const imgs=[...document.querySelectorAll('#world img')]; return imgs.length>0 && imgs.every(i => i.complete && i.naturalWidth>0); })()";

async function openPreview(cdp, nodeId) {
  await evaluate(cdp, `(() => {
    window.__p3Click = null;
    if (!window.__p3Hooked) { window.__p3Hooked = true;
      document.addEventListener('click', (e) => { if (e.target.closest?.('#previewDownloadBtn')) window.__p3Click = Date.now(); }, true);
    }
    openImagePreviewSmart(${JSON.stringify(nodeId)}, 0);
  })()`);
  await waitFor(cdp, `imageEditMode==='preview' && document.getElementById('imageEditModal')?.classList.contains('open') && (()=>{const i=document.querySelector('#previewStage img'); return i && i.complete && i.naturalWidth>0 && i.getBoundingClientRect().width>0;})()`, 30000, 50);
  await sleep(180);
}

async function trial(proxyBase, index, profile) {
  resetCanvas();
  const browser = await launchBrowser({ width: 1440, height: 900, profile });
  const { cdp } = browser;
  const target = KEY === 'download_empty' ? 'dl-target' : 'syn-node-000';
  try {
    await cdp.send('Network.setCookie', { name: 'studio_session', value: state.session_token, url: proxyBase, path: '/' });
    const navAt = Date.now();
    await navigate(cdp, `${proxyBase}/static/smart-canvas.html?id=${state.canvases[KEY]}`);
    await waitFor(cdp, `typeof canvas!=='undefined' && canvas && canvas.id===${JSON.stringify(state.canvases[KEY])} && nodes.length===${EXPECT[KEY]} && document.readyState==='complete'`, 120000, 50);
    if (MODE === 'warm') {
      await waitFor(cdp, ALL_IMAGES, 180000, 100);
    } else {
      await waitFor(cdp, `(() => { const el=document.querySelector('#world .image-node[data-id="${target}"] img.node-img'); return el && el.complete && el.naturalWidth>0; })()`, 30000, 50);
    }
    const readyMs = Date.now() - navAt;
    await openPreview(cdp, target);
    const dir = path.join(DOWNLOADS, `${TAG}-${index + 1}`);
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
    await cdp.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: dir, eventsEnabled: true });
    const downloadEvents = [];
    cdp.on('Browser.downloadProgress', (p) => downloadEvents.push({ at: Date.now(), ...p }));
    currentTag = `${TAG}-${index + 1}`;
    records = [];
    await evaluate(cdp, 'window.__p3Click=null;');
    const clickEpoch = Date.now();
    await evaluate(cdp, "document.getElementById('previewDownloadBtn').click()", false);
    const deadline = Date.now() + 30000;
    let done = null;
    while (Date.now() < deadline) {
      done = downloadEvents.find((e) => e.state === 'completed' || e.state === 'canceled');
      if (done) break;
      await sleep(20);
    }
    await sleep(150);
    const pageClick = await evaluate(cdp, 'window.__p3Click');
    const record = records.find((r) => r.path.includes('/api/download-output')) || {};
    const files = fs.readdirSync(dir);
    const fileBytes = files.length ? fs.statSync(path.join(dir, files[0])).size : 0;
    const hash = files.length ? crypto.createHash('sha256').update(fs.readFileSync(path.join(dir, files[0]))).digest('hex') : null;
    const firstProgress = downloadEvents.find((e) => (e.receivedBytes || 0) > 0);
    return {
      trialId: `${TAG}-${index + 1}`, mode: MODE, canvas: KEY, index: index + 1,
      ok: Boolean(done && done.state === 'completed' && fileBytes === SOURCE_BYTES && hash === SOURCE_HASH),
      readyMs,
      // Node 侧用 Date.now 统一，误差在毫秒级。
      clickToProxyReqMs: record.startedAt ? record.startedAt - (pageClick || clickEpoch) : null,
      proxyReqToHeadersMs: record.headersAt ? record.headersAt - record.startedAt : null,
      proxyHeadersToFirstChunkMs: record.firstChunkAt ? record.firstChunkAt - record.headersAt : null,
      proxyFirstChunkToEndMs: record.endAt ? record.endAt - record.firstChunkAt : null,
      proxyTotalMs: record.endAt ? record.endAt - (pageClick || clickEpoch) : null,
      proxyStatus: record.status ?? null,
      proxyBytes: record.bytes ?? null,
      downloadStartToFirstProgressMs: downloadEvents.length && firstProgress ? firstProgress.at - (pageClick || clickEpoch) : null,
      clickToCompletedMs: done ? done.at - (pageClick || clickEpoch) : null,
      downloadedBytes: fileBytes, hashMatch: hash === SOURCE_HASH, fileName: files[0] ?? null,
    };
  } finally {
    await closeBrowser(browser, { keepProfile: Boolean(profile) });
  }
}

async function main() {
  const server = await makeProxy();
  const proxyBase = `http://127.0.0.1:${server.address().port}`;
  console.log('代理', proxyBase, '->', state.base_url);
  const profile = MODE === 'warm' ? path.join(WORKDIR, `p3-warm-profile-${KEY}`) : null;
  if (profile) fs.mkdirSync(profile, { recursive: true });
  const trials = [];
  const file = path.join(RESULTS_DIR, `${TAG}.json`);
  try {
    for (let index = 0; index < N; index += 1) {
      const entry = await trial(proxyBase, index, profile);
      trials.push(entry);
      fs.writeFileSync(file, JSON.stringify({ tag: TAG, mode: MODE, canvas: KEY, proxy: proxyBase, trials }, null, 2));
      console.log(
        entry.trialId, `ok=${entry.ok}`,
        `click→req=${entry.clickToProxyReqMs} req→hdr=${entry.proxyReqToHeadersMs}`,
        `hdr→首块=${entry.proxyHeadersToFirstChunkMs} 首块→完=${entry.proxyFirstChunkToEndMs}`,
        `总计=${entry.proxyTotalMs} 浏览器完成=${entry.clickToCompletedMs}`,
        `bytes=${entry.downloadedBytes} hash=${entry.hashMatch}`,
      );
    }
  } finally {
    server.close();
  }
  console.log('DONE', TAG, '->', file);
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
