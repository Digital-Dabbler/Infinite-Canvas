import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const CHROME = process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';

export class CDP {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.seq = 0;
    this.pending = new Map();
    this.handlers = new Map();
    this.closed = false;
    this.opened = new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve, { once: true });
      this.ws.addEventListener('error', reject, { once: true });
    });
    this.ws.addEventListener('close', () => { this.closed = true; });
    this.ws.addEventListener('message', (event) => {
      const message = JSON.parse(String(event.data));
      if (message.id && this.pending.has(message.id)) {
        const { resolve, reject } = this.pending.get(message.id);
        this.pending.delete(message.id);
        if (message.error) reject(new Error(message.error.message || JSON.stringify(message.error)));
        else resolve(message.result || {});
        return;
      }
      if (!message.method) return;
      for (const handler of this.handlers.get(message.method) || []) {
        try { handler(message.params || {}); } catch (_) { /* 监听器异常不影响测量主流程 */ }
      }
    });
  }
  on(method, handler) {
    if (!this.handlers.has(method)) this.handlers.set(method, []);
    this.handlers.get(method).push(handler);
  }
  async send(method, params = {}) {
    await this.opened;
    if (this.closed) throw new Error(`CDP closed before ${method}`);
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  close() { try { this.ws.close(); } catch (_) { /* ignore */ } }
}

async function freePort() {
  return await new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

export async function launchBrowser(options = {}) {
  if (!fs.existsSync(CHROME)) throw new Error(`找不到 Chrome: ${CHROME}`);
  const profile = options.profile || fs.mkdtempSync(path.join(os.tmpdir(), 'canvas-perf-chrome-'));
  let lastError = null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      return await launchOnce(profile, options);
    } catch (error) {
      lastError = error;
      await sleep(1500);
    }
  }
  throw lastError;
}

async function launchOnce(profile, options) {
  const debugPort = await freePort();
  const width = options.width || 1440;
  const height = options.height || 900;
  const args = [
    '--headless=new', '--hide-scrollbars', '--no-first-run', '--no-default-browser-check',
    '--disable-extensions', '--disable-background-networking', '--disable-component-update', '--disable-sync',
    '--mute-audio', `--remote-debugging-port=${debugPort}`, '--remote-allow-origins=*',
    `--user-data-dir=${profile}`, `--window-size=${width},${height}`,
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', 'about:blank',
  ];
  if (options.disableGpu !== false) args.splice(1, 0, '--disable-gpu');
  const chrome = spawn(CHROME, args, { stdio: 'ignore', windowsHide: true });
  try {
    let target = null;
    for (let i = 0; i < 240; i += 1) {
      try {
        const targets = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json();
        target = targets.find((item) => item.type === 'page');
        if (target) break;
      } catch (_) { /* 端口尚未打开 */ }
      await sleep(75);
    }
    if (!target) throw new Error('Chrome 没有暴露页面目标');
    const cdp = new CDP(target.webSocketDebuggerUrl);
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Network.enable');
    await cdp.send('Performance.enable');
    const version = await cdp.send('Browser.getVersion');
    return { chrome, cdp, profile, debugPort, version };
  } catch (error) {
    try { chrome.kill(); } catch (_) { /* ignore */ }
    throw error;
  }
}

export async function closeBrowser(browser, options = {}) {
  if (!browser) return;
  try {
    await Promise.race([browser.cdp.send('Browser.close').catch(() => {}), sleep(1500)]);
  } catch (_) { /* ignore */ }
  try { browser.cdp.close(); } catch (_) { /* ignore */ }
  // 等进程真正退出，否则同一配置目录的下一次启动会拿不到调试目标。
  try {
    if (browser.chrome && browser.chrome.exitCode === null) {
      browser.chrome.kill();
      await Promise.race([
        new Promise((resolve) => browser.chrome.once('exit', resolve)),
        sleep(3000),
      ]);
    }
  } catch (_) { /* ignore */ }
  if (!options.keepProfile) {
    await sleep(200);
    try { fs.rmSync(browser.profile, { recursive: true, force: true }); } catch (_) { /* ignore */ }
  }
}

export async function evaluate(cdp, expression, awaitPromise = true) {
  const result = await cdp.send('Runtime.evaluate', {
    expression, awaitPromise, returnByValue: true, userGesture: true,
  });
  if (result.exceptionDetails) {
    throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text || '页面脚本异常');
  }
  return result.result?.value;
}

export async function waitFor(cdp, expression, timeout = 90000, interval = 50) {
  const end = Date.now() + timeout;
  let lastError = null;
  while (Date.now() < end) {
    try {
      if (await evaluate(cdp, expression, false)) return true;
    } catch (error) { lastError = error; }
    await sleep(interval);
  }
  throw new Error(`等待超时: ${lastError?.message || expression}`);
}

export async function navigate(cdp, url) {
  await cdp.send('Page.navigate', { url });
}

export async function screenshot(cdp, file) {
  const shot = await cdp.send('Page.captureScreenshot', { format: 'png', fromSurface: true });
  fs.writeFileSync(file, Buffer.from(shot.data, 'base64'));
}
