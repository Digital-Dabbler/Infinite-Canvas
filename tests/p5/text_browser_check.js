/*
 * P5-B isolated text prototype browser acceptance.
 * Serves only tests/p5 assets from localhost; no production service or generation calls.
 */
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const OUT_DIR = path.resolve(process.argv[2] || path.join(ROOT, 'rh-output', 'p5-text-evidence'));
const CHROME = process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' };
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const results = [];
const requests = [];
function check(name, condition, detail) {
  const ok = Boolean(condition);
  results.push({ name, ok, detail: detail === undefined ? '' : String(detail) });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok || detail === undefined ? '' : ' :: ' + detail}`);
  if (!ok) throw new Error(`check failed: ${name}${detail === undefined ? '' : ' :: ' + detail}`);
}
function startStaticServer() {
  const server = http.createServer((req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); res.end(); return; }
    let pathname;
    try { pathname = decodeURIComponent(new URL(req.url, 'http://127.0.0.1').pathname); } catch (_) { res.writeHead(400); res.end(); return; }
    requests.push(pathname);
    if (!pathname.startsWith('/tests/p5/')) { res.writeHead(403); res.end('isolated server'); return; }
    const target = path.resolve(ROOT, '.' + pathname);
    if (!target.startsWith(ROOT + path.sep) || !fs.existsSync(target) || !fs.statSync(target).isFile()) { res.writeHead(404); res.end('not found'); return; }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(target).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    if (req.method === 'HEAD') { res.end(); return; }
    fs.createReadStream(target).pipe(res);
  });
  return new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port })); });
}
class CDP {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.seq = 0;
    this.pending = new Map();
    this.handlers = new Map();
    this.opened = new Promise((resolve, reject) => { this.ws.addEventListener('open', resolve, { once: true }); this.ws.addEventListener('error', reject, { once: true }); });
    this.ws.addEventListener('message', event => {
      const message = JSON.parse(String(event.data));
      if (message.id && this.pending.has(message.id)) {
        const job = this.pending.get(message.id);
        this.pending.delete(message.id);
        if (message.error) job.reject(new Error(message.error.message || 'CDP error')); else job.resolve(message.result || {});
      } else if (message.method) {
        for (const handler of this.handlers.get(message.method) || []) handler(message.params || {});
      }
    });
  }
  on(method, handler) { if (!this.handlers.has(method)) this.handlers.set(method, []); this.handlers.get(method).push(handler); }
  async send(method, params = {}) {
    await this.opened;
    const id = ++this.seq;
    return new Promise((resolve, reject) => { this.pending.set(id, { resolve, reject }); this.ws.send(JSON.stringify({ id, method, params })); });
  }
  close() { try { this.ws.close(); } catch (_) {} }
}

async function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  if (!fs.existsSync(CHROME)) throw new Error(`Chrome not found: ${CHROME}`);
  const { server, port } = await startStaticServer();
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'p5-text-chrome-'));
  const chrome = spawn(CHROME, [
    '--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-first-run', '--no-default-browser-check',
    '--disable-extensions', '--disable-background-networking', '--disable-component-update', '--disable-sync', '--mute-audio',
    '--remote-debugging-port=0', '--remote-allow-origins=*', `--user-data-dir=${profile}`, '--window-size=1440,900',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', 'about:blank',
  ], { stdio: 'ignore', windowsHide: true });
  const cleanup = () => {
    try { chrome.kill(); } catch (_) {}
    try { server.close(); } catch (_) {}
    setTimeout(() => { try { fs.rmSync(profile, { recursive: true, force: true }); } catch (_) {} }, 300);
  };
  try {
    const portFile = path.join(profile, 'DevToolsActivePort');
    let debugPort = 0;
    for (let i = 0; i < 120; i += 1) {
      if (fs.existsSync(portFile)) {
        const first = fs.readFileSync(portFile, 'utf8').split(/\r?\n/)[0];
        if (/^\d+$/.test(first)) { debugPort = Number(first); break; }
      }
      await sleep(100);
    }
    if (!debugPort) throw new Error('Chrome DevTools port did not open');
    let pageTarget = null;
    for (let i = 0; i < 50; i += 1) {
      const targets = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json();
      pageTarget = targets.find(t => t.type === 'page');
      if (pageTarget) break;
      await sleep(100);
    }
    if (!pageTarget) throw new Error('No Chrome page target');
    const cdp = new CDP(pageTarget.webSocketDebuggerUrl);
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Network.enable');
    const pageErrors = [];
    const consoleErrors = [];
    const externalRequests = [];
    cdp.on('Runtime.exceptionThrown', event => { pageErrors.push(event.exceptionDetails?.exception?.description || event.exceptionDetails?.text || 'exception'); });
    cdp.on('Runtime.consoleAPICalled', event => { if (event.type === 'error') consoleErrors.push('console.error'); });
    cdp.on('Network.requestWillBeSent', event => {
      const raw = event.request?.url || '';
      if (/^https?:\/\//i.test(raw) && !raw.startsWith(`http://127.0.0.1:${port}/`)) externalRequests.push(raw);
    });
    async function evalJs(expression, awaitPromise = false) {
      const result = await cdp.send('Runtime.evaluate', { expression, awaitPromise, returnByValue: true, userGesture: true });
      if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text || 'evaluate failed');
      return result.result?.value;
    }
    async function waitFor(expression, timeoutMs = 8000) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        try { if (await evalJs(expression)) return true; } catch (_) {}
        await sleep(70);
      }
      throw new Error(`waitFor timeout: ${expression} pageErrors=${JSON.stringify(pageErrors)} requests=${JSON.stringify(requests)}`);
    }
    async function viewport(width, height) {
      await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
      await sleep(120);
    }
    async function screenshot(name) {
      await sleep(150);
      const shot = await cdp.send('Page.captureScreenshot', { format: 'png', fromSurface: true, captureBeyondViewport: false });
      const file = path.join(OUT_DIR, name);
      fs.writeFileSync(file, Buffer.from(shot.data, 'base64'));
      console.log(`SHOT ${file}`);
    }
    async function mouse(type, x, y, extra = {}) { await cdp.send('Input.dispatchMouseEvent', { type, x, y, ...extra }); }
    async function clickAt(point) {
      await mouse('mouseMoved', point.x, point.y, { button: 'none', buttons: 0 });
      await mouse('mousePressed', point.x, point.y, { button: 'left', buttons: 1, clickCount: 1 });
      await mouse('mouseReleased', point.x, point.y, { button: 'left', buttons: 0, clickCount: 1 });
      await sleep(100);
    }
    async function clickElement(selector) {
      const center = await evalJs(`(() => { const el=document.querySelector(${JSON.stringify(selector)}); if(!el) return null; el.scrollIntoView({block:'center',inline:'nearest'}); const r=el.getBoundingClientRect(); return {x:r.left+r.width/2,y:r.top+r.height/2,w:r.width,h:r.height,disabled:!!el.disabled}; })()`);
      if (!center || center.w <= 0 || center.h <= 0 || center.disabled) throw new Error(`element not clickable: ${selector}`);
      await clickAt({ x: center.x, y: center.y });
    }
    async function pressKey(key, code, vk, text = '') {
      const enterText = key === 'Enter' && !text ? '\r' : text;
      await cdp.send('Input.dispatchKeyEvent', { type: enterText ? 'keyDown' : 'rawKeyDown', key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, text: enterText || '', unmodifiedText: enterText || '' });
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk });
      await sleep(100);
    }

    await viewport(1440, 900);
    await cdp.send('Page.navigate', { url: `http://127.0.0.1:${port}/tests/p5/psd-text-prototype.html` });
    await waitFor("document.readyState === 'complete' && !!window.PsdTextPrototype && !!document.getElementById('textPrototypeApp') && document.querySelectorAll('.proof-row').length === 5");
    await sleep(180);

    const initial = await evalJs(`(() => {
      const rows=[...document.querySelectorAll('.proof-row')];
      const expected=window.PsdTextPrototype.SYNTHETIC_ENTRIES;
      const firstPre=rows[0].querySelector('.proof-text');
      const style=getComputedStyle(firstPre);
      const localized={};
      for(const el of document.querySelectorAll('[data-i18n]')) localized[el.dataset.i18n]=el.textContent.trim();
      const buttons=[...document.querySelectorAll('.copy-button')];
      return {
        title:document.title,h1:document.getElementById('prototypeTitle').textContent.trim(),lang:document.documentElement.lang,
        theme:document.documentElement.dataset.theme,locale:document.getElementById('textPrototypeApp').dataset.locale,
        rows:rows.length,exact:rows.every((row,i)=>row.querySelector('.proof-text').textContent===expected[i].text),
        duplicateCount:rows.filter(row=>row.querySelector('.proof-text').textContent==='JACKPOT').length,
        injectedTags:document.querySelectorAll('#proofList img,#proofList script').length,xss:window.__psdTextPrototypeXss,
        whiteSpace:style.whiteSpace,overflowWrap:style.overflowWrap,userSelect:style.userSelect,
        buttonTexts:buttons.map(b=>b.textContent.trim()),ariaLabels:buttons.map(b=>b.getAttribute('aria-label')),
        ariaDescribed:buttons.every(b=>b.getAttribute('aria-describedby').split(/\\s+/).every(id=>!!document.getElementById(id))),
        listRole:document.getElementById('proofList').getAttribute('role'),rowRoles:rows.every(r=>r.getAttribute('role')==='listitem'),
        liveRole:document.getElementById('copyLive').getAttribute('role'),liveAttr:document.getElementById('copyLive').getAttribute('aria-live'),
        localized,messages:window.PsdTextPrototype.MESSAGES.zh,hasStartButton:!![...document.querySelectorAll('button')].find(b=>b.textContent.includes('Start Split')),
      };
    })()`);
    check('isolated prototype boots as synthetic text proofing desk', initial.title === initial.messages.docTitle && initial.h1 === initial.messages.title && initial.lang === 'zh-CN' && initial.theme === 'dark' && initial.locale === 'zh', JSON.stringify({ title: initial.title, h1: initial.h1 }));
    check('five synthetic entries render exactly, duplicates distinct and no injected tags', initial.rows === 5 && initial.exact && initial.duplicateCount === 2 && initial.injectedTags === 0 && initial.xss === undefined, JSON.stringify({ rows: initial.rows, exact: initial.exact, dup: initial.duplicateCount }));
    check('long mixed text uses pre-wrap/anywhere and remains selectable', initial.whiteSpace === 'pre-wrap' && initial.overflowWrap === 'anywhere' && initial.userSelect !== 'none', JSON.stringify({ ws: initial.whiteSpace, wrap: initial.overflowWrap, select: initial.userSelect }));
    check('copy buttons are per-entry accessible controls with no submit action', initial.buttonTexts.length === 5 && initial.buttonTexts.every(t => t === initial.messages.copy) && initial.ariaLabels[0] === initial.messages.copyAria.replace('{n}', '1') && initial.ariaDescribed && initial.listRole === 'list' && initial.rowRoles && initial.liveRole === 'status' && initial.liveAttr === 'polite' && !initial.hasStartButton, JSON.stringify({ labels: initial.ariaLabels }));
    check('labels clearly state synthetic/unwired status and no production claim', initial.localized.disclaimer === initial.messages.disclaimer && initial.localized.footer === initial.messages.footer && initial.localized.badge === initial.messages.badge, initial.localized.disclaimer);
    await screenshot('p5-proto-00-desktop-dark.png');

    await clickElement('#prototypeTheme');
    const light = await evalJs("(() => { const s=getComputedStyle(document.querySelector('.proof-sheet')); return {theme:document.documentElement.dataset.theme,appTheme:document.getElementById('textPrototypeApp').dataset.theme,button:document.getElementById('prototypeTheme').textContent.trim(),sheet:s.backgroundColor}; })()");
    check('light theme toggles root and button without touching entries', light.theme === 'light' && light.appTheme === 'light' && light.button === initial.messages.themeToDark && light.sheet === 'rgb(253, 249, 239)', JSON.stringify(light));
    await evalJs("window.scrollTo(0,0)");
    await screenshot('p5-proto-01-desktop-light.png');
    await clickElement('#prototypeTheme');
    check('dark theme restores', await evalJs(`document.documentElement.dataset.theme==='dark' && document.getElementById('prototypeTheme').textContent.trim()===${JSON.stringify(initial.messages.themeToLight)}`));

    const clipboardSetup = await evalJs(`(() => {
      window.__p5Clipboard={writes:[],attempts:0,mode:'resolve'};
      try { Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText:async text=>{window.__p5Clipboard.attempts+=1;if(window.__p5Clipboard.mode==='reject')throw new Error('clipboard_denied');window.__p5Clipboard.writes.push(String(text));}}}); } catch (_) {}
      window.__p5OrigExec=document.execCommand;
      return !!(navigator.clipboard&&typeof navigator.clipboard.writeText==='function');
    })()`);
    check('clipboard boundary stub installed in browser', clipboardSetup === true, clipboardSetup);

    await clickElement('[data-copy-for="synthetic-4"]');
    await waitFor("document.querySelector('.proof-row[data-entry-id=\"synthetic-4\"]').dataset.copyState==='copied'");
    const copied = await evalJs(`(() => { const row=document.querySelector('.proof-row[data-entry-id="synthetic-4"]'); const pre=row.querySelector('.proof-text'); return {writes:window.__p5Clipboard.writes.slice(),state:row.dataset.copyState,method:row.dataset.copyMethod,feedback:row.querySelector('.proof-row__feedback').textContent,badge:row.querySelector('.proof-row__badge').textContent,live:document.getElementById('copyLive').textContent,tabIndex:pre.tabIndex,xss:window.__psdTextPrototypeXss,resetDisabled:document.getElementById('prototypeReset').disabled,expected:window.PsdTextPrototype.SYNTHETIC_ENTRIES[3].text}; })()`);
    check('mouse click copies exact multiline HTML-like text and trailing spaces', copied.writes.length === 1 && copied.writes[0] === copied.expected && copied.method === 'clipboard' && copied.state === 'copied' && copied.xss === undefined, JSON.stringify({ writes: copied.writes.length, exact: copied.writes[0] === copied.expected, method: copied.method }));
    check('copy success is reported in row, badge and live status', copied.feedback === initial.messages.copied && copied.badge === initial.messages.copiedBadge && copied.live === initial.messages.liveCopied.replace('{n}', '4').replace('{chars}', String(copied.expected.length)) && copied.resetDisabled === false && copied.tabIndex === -1, JSON.stringify({ feedback: copied.feedback, live: copied.live }));
    await screenshot('p5-proto-02-copy-success.png');

    await evalJs("window.__p5Clipboard.mode='reject'; document.execCommand=()=>true;");
    await clickElement('[data-copy-for="synthetic-3"]');
    await waitFor("document.querySelector('.proof-row[data-entry-id=\"synthetic-3\"]').dataset.copyState==='copied'");
    const execPath = await evalJs("(() => { const row=document.querySelector('.proof-row[data-entry-id=\"synthetic-3\"]'); return {state:row.dataset.copyState,method:row.dataset.copyMethod,writes:window.__p5Clipboard.writes.length,attempts:window.__p5Clipboard.attempts,leftover:document.querySelectorAll('textarea').length,live:document.getElementById('copyLive').textContent}; })()");
    check('rejected Clipboard API falls back to execCommand and removes temp textarea', execPath.state === 'copied' && execPath.method === 'execCommand' && execPath.writes === 1 && execPath.attempts >= 2 && execPath.leftover === 0 && execPath.live.includes('3'), JSON.stringify(execPath));

    await evalJs("window.__p5Clipboard.mode='reject'; document.execCommand=()=>false;");
    await clickElement('[data-copy-for="synthetic-5"]');
    await waitFor("document.querySelector('.proof-row[data-entry-id=\"synthetic-5\"]').dataset.copyState==='failed'");
    const failed = await evalJs(`(() => { const row=document.querySelector('.proof-row[data-entry-id="synthetic-5"]'); const pre=row.querySelector('.proof-text'); const sel=window.getSelection(); return {state:row.dataset.copyState,method:row.dataset.copyMethod,feedback:row.querySelector('.proof-row__feedback').textContent,badge:row.querySelector('.proof-row__badge').textContent,live:document.getElementById('copyLive').textContent,selected:sel?sel.toString():'',activeIsPre:document.activeElement===pre,outline:getComputedStyle(pre).outlineStyle,leftover:document.querySelectorAll('textarea').length,row4State:document.querySelector('.proof-row[data-entry-id="synthetic-4"]').dataset.copyState}; })()`);
    check('failure never reports success; selects original text for manual copy', failed.state === 'failed' && failed.method === '' && failed.feedback === initial.messages.copyFailed && failed.badge === initial.messages.failedBadge && failed.live === initial.messages.liveFailed.replace('{n}', '5') && failed.selected === 'JACKPOT' && failed.activeIsPre && failed.outline === 'dashed' && failed.leftover === 0 && failed.row4State === 'copied', JSON.stringify({ state: failed.state, selected: failed.selected, active: failed.activeIsPre, outline: failed.outline, live: failed.live }));
    await screenshot('p5-proto-03-copy-failure.png');

    await clickElement('#prototypeReset');
    await waitFor("[...document.querySelectorAll('.proof-row')].every(r=>r.dataset.copyState==='idle')");
    const resetState = await evalJs("({live:document.getElementById('copyLive').textContent,disabled:document.getElementById('prototypeReset').disabled,feedback:[...document.querySelectorAll('.proof-row__feedback')].map(e=>e.textContent)})");
    check('clear action resets copied/failed states and feedback', resetState.live === initial.messages.liveCleared && resetState.disabled === true && resetState.feedback.every(t => t === ''), JSON.stringify(resetState));

    await evalJs("window.__p5Clipboard.mode='resolve'; document.execCommand=window.__p5OrigExec; document.getElementById('prototypeTheme').focus();");
    await pressKey('Tab', 'Tab', 9);
    const tabTarget = await evalJs("(() => { const el=document.activeElement; const s=getComputedStyle(el); return {cls:el.className,entry:el.dataset.copyFor,tag:el.tagName,outline:s.outlineStyle,width:s.outlineWidth}; })()");
    check('Tab reaches first copy button with visible focus outline', tabTarget.cls === 'copy-button' && tabTarget.entry === 'synthetic-1' && tabTarget.tag === 'BUTTON' && tabTarget.outline === 'solid' && parseFloat(tabTarget.width) > 0, JSON.stringify(tabTarget));
    await pressKey('Enter', 'Enter', 13);
    await waitFor("document.querySelector('.proof-row[data-entry-id=\"synthetic-1\"]').dataset.copyState==='copied'");
    await pressKey('Tab', 'Tab', 9);
    const tab2 = await evalJs("document.activeElement.dataset.copyFor || ''");
    check('second Tab reaches next copy button', tab2 === 'synthetic-2', tab2);
    await pressKey(' ', 'Space', 32, ' ');
    await waitFor("document.querySelector('.proof-row[data-entry-id=\"synthetic-2\"]').dataset.copyState==='copied'");
    const keyboardCopy = await evalJs("({writes:window.__p5Clipboard.writes.slice(),live:document.getElementById('copyLive').textContent})");
    check('Enter and Space activate per-entry copy for their own text', keyboardCopy.writes.length === 3 && keyboardCopy.writes[1] === 'JACKPOT' && keyboardCopy.writes[2] === '16,347,963' && keyboardCopy.live === initial.messages.liveCopied.replace('{n}', '2').replace('{chars}', '10'), JSON.stringify(keyboardCopy));

    await evalJs("(() => { const s=document.getElementById('prototypeDataset'); s.value='empty'; s.dispatchEvent(new Event('change',{bubbles:true})); })()");
    await waitFor("document.getElementById('proofEmpty').hidden===false && document.querySelectorAll('.proof-row').length===0");
    const empty = await evalJs("({rows:document.querySelectorAll('.proof-row').length,listHidden:document.getElementById('proofList').hidden,emptyHidden:document.getElementById('proofEmpty').hidden,title:document.querySelector('.proof-empty__title').textContent,summary:document.getElementById('prototypeSummary').textContent,buttons:document.querySelectorAll('.copy-button').length,resetDisabled:document.getElementById('prototypeReset').disabled})");
    check('empty sample shows empty state without fake controls', empty.rows === 0 && empty.listHidden && !empty.emptyHidden && empty.title === initial.messages.emptyTitle && empty.summary === initial.messages.summaryEmpty && empty.buttons === 0 && empty.resetDisabled, JSON.stringify(empty));
    await screenshot('p5-proto-04-empty.png');
    await evalJs("(() => { const s=document.getElementById('prototypeDataset'); s.value='recognized'; s.dispatchEvent(new Event('change',{bubbles:true})); })()");
    await waitFor("document.querySelectorAll('.proof-row').length===5 && document.getElementById('proofEmpty').hidden");

    await clickElement('#prototypeLocale');
    const english = await evalJs("(() => { const rows=[...document.querySelectorAll('.proof-row')]; const m=window.PsdTextPrototype.MESSAGES.en; return {locale:document.getElementById('textPrototypeApp').dataset.locale,lang:document.documentElement.lang,title:document.title,h1:document.getElementById('prototypeTitle').textContent.trim(),subtitle:document.querySelector('.prototype-subtitle').textContent,summary:document.getElementById('prototypeSummary').textContent,buttons:[...document.querySelectorAll('.copy-button')].map(b=>b.textContent.trim()),aria0:document.querySelector('.copy-button').getAttribute('aria-label'),disclaimer:document.querySelector('.prototype-disclaimer').textContent,exact:rows.every((r,i)=>r.querySelector('.proof-text').textContent===window.PsdTextPrototype.SYNTHETIC_ENTRIES[i].text),messages:m}; })()");
    check('English toggle translates chrome/controls/dynamic text but preserves originals', english.locale === 'en' && english.lang === 'en' && english.title === english.messages.docTitle && english.h1 === english.messages.title && english.subtitle === english.messages.subtitle && english.summary === english.messages.summary.replace('{n}', '5') && english.buttons.every(t => t === english.messages.copy) && english.aria0 === english.messages.copyAria.replace('{n}', '1') && english.disclaimer === english.messages.disclaimer && english.exact, JSON.stringify({ locale: english.locale, h1: english.h1 }));

    await clickElement('#prototypeTheme');
    await viewport(390, 844);
    await evalJs("window.scrollTo(0,0)");
    const mobile390 = await evalJs(`(() => { const buttons=[...document.querySelectorAll('.copy-button')]; const rows=[...document.querySelectorAll('.proof-row')]; const controls=[...document.querySelectorAll('.prototype-controls select,.prototype-controls button')]; const pre=rows[0].querySelector('.proof-text'); return {theme:document.documentElement.dataset.theme,innerWidth:window.innerWidth,docScroll:document.documentElement.scrollWidth,bodyScroll:document.body.scrollWidth,minButton:Math.min(...buttons.map(b=>b.getBoundingClientRect().height)),controlMin:Math.min(...controls.map(b=>b.getBoundingClientRect().height)),allInside:buttons.every(b=>{const r=b.getBoundingClientRect();return r.left>=0&&r.right<=innerWidth;}),preScroll:pre.scrollWidth,preClient:pre.clientWidth,rows:rows.length,font:parseFloat(getComputedStyle(pre).fontSize)}; })()`);
    check('390px English light layout has no horizontal overflow and 44px actions', mobile390.theme === 'light' && mobile390.innerWidth === 390 && mobile390.docScroll <= 390 && mobile390.bodyScroll <= 390 && mobile390.minButton >= 44 && mobile390.controlMin >= 44 && mobile390.allInside && mobile390.preScroll <= mobile390.preClient + 1 && mobile390.rows === 5 && mobile390.font >= 14, JSON.stringify(mobile390));
    await screenshot('p5-proto-05-mobile-390-en-light.png');

    await viewport(320, 568);
    await evalJs("window.scrollTo(0,0)");
    const mobile320 = await evalJs(`(() => { const buttons=[...document.querySelectorAll('.copy-button')]; const controls=[...document.querySelectorAll('.prototype-controls select,.prototype-controls button')]; const rows=[...document.querySelectorAll('.proof-row')]; return {innerWidth:window.innerWidth,docScroll:document.documentElement.scrollWidth,bodyScroll:document.body.scrollWidth,controlsInside:controls.every(e=>{const r=e.getBoundingClientRect();return r.left>=0&&r.right<=innerWidth;}),buttonsInside:buttons.every(e=>{const r=e.getBoundingClientRect();return r.left>=0&&r.right<=innerWidth&&r.height>=44;}),rowsInside:rows.every(e=>{const r=e.getBoundingClientRect();return r.left>=0&&r.right<=innerWidth;}),cssLoaded:getComputedStyle(document.querySelector('.proof-row')).display==='grid'}; })()`);
    check('320px narrow layout keeps controls, rows and buttons inside viewport', mobile320.innerWidth === 320 && mobile320.docScroll <= 320 && mobile320.bodyScroll <= 320 && mobile320.controlsInside && mobile320.buttonsInside && mobile320.rowsInside && mobile320.cssLoaded, JSON.stringify(mobile320));
    await screenshot('p5-proto-06-mobile-320-en-light.png');

    check('no uncaught page exceptions or console errors', pageErrors.length === 0 && consoleErrors.length === 0, JSON.stringify({ pageErrors, consoleErrors }));
    check('no external requests; only isolated static prototype assets', externalRequests.length === 0 && requests.every(p => p.startsWith('/tests/p5/')) && requests.includes('/tests/p5/psd-text-prototype.html') && requests.includes('/tests/p5/psd-text-prototype.css') && requests.includes('/tests/p5/psd-text-prototype.js') && requests.length <= 4, JSON.stringify({ externalRequests, requests }));
    fs.writeFileSync(path.join(OUT_DIR, 'browser-report.json'), JSON.stringify({ testedAt: new Date().toISOString(), results, pageErrors, consoleErrors, externalRequests, requests }, null, 2));
    console.log(`ALL PASS ${results.length}`);
    cdp.close();
  } finally { cleanup(); }
}
main().then(() => process.exit(0)).catch(error => { console.error(error.stack || error); process.exitCode = 1; });
