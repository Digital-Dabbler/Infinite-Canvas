/* 识别文字面板视觉验收：本地静态服务 + 无头 Chrome 截图（不连生产服务、不联网）。 */
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const OUT = path.resolve(process.argv[2] || path.join(ROOT, 'rh-output', 'p5-text-panel'));
const CHROME = process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' };
const sleep = ms => new Promise(r => setTimeout(r, ms));

const server = http.createServer((req, res) => {
    const url = decodeURIComponent((req.url || '/').split('?')[0]);
    const rel = url === '/' ? 'tests/p5/psd-text-panel-harness.html' : url.replace(/^\//, '');
    const file = path.join(ROOT, rel);
    if (!file.startsWith(ROOT)) { res.writeHead(403).end(); return; }
    fs.readFile(file, (err, buf) => {
        if (err) { res.writeHead(404).end('not found'); return; }
        res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream' });
        res.end(buf);
    });
});

function runChrome(args) {
    return spawn(CHROME, args, { stdio: ['ignore', 'pipe', 'pipe'] });
}

function runChromeDump(port, width, height, theme, state) {
    return new Promise(resolve => {
        const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'psd-panel-dom-'));
        const child = runChrome([
            '--headless=new', '--disable-gpu', '--no-first-run', `--user-data-dir=${profile}`,
            `--window-size=${width},${height}`, '--virtual-time-budget=3000', '--dump-dom',
            `http://127.0.0.1:${port}/?theme=${theme}&state=${state || 'filled'}`,
        ]);
        const out = [];
        child.stdout.on('data', d => out.push(String(d)));
        child.on('exit', () => resolve(out.join('')));
    });
}

async function capture(port, name, width, height, theme, state) {
    const file = path.join(OUT, name + '.png');
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'psd-panel-'));
    const child = runChrome([
        '--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-first-run',
        `--user-data-dir=${profile}`, `--window-size=${width},${height}`,
        '--virtual-time-budget=3000', `--screenshot=${file}`,
        `http://127.0.0.1:${port}/?theme=${theme}&state=${state || 'filled'}`,
    ]);
    const err = [];
    child.stderr.on('data', d => err.push(String(d)));
    await new Promise(r => child.on('exit', r));
    await sleep(150);
    const ok = fs.existsSync(file) && fs.statSync(file).size > 5000;
    const dom = await runChromeDump(port, width, height, theme, state);
    const panelOk = /PANEL_OK/.test(dom);
    const pass = ok && panelOk;
    const title = (dom.match(/<title>([^<]*)<\/title>/) || [,''])[1];
    console.log(`${pass ? 'PASS' : 'FAIL'} ${name}.png (${width}x${height}, ${theme}) ${title}`
        + (pass ? '' : ` :: err=${err.join('').slice(-300)}`));
    return pass;
}

(async () => {
    fs.mkdirSync(OUT, { recursive: true });
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const port = server.address().port;
    const results = [];
    results.push(await capture(port, 'panel-desktop-light', 1280, 800, 'light'));
    results.push(await capture(port, 'panel-narrow-390', 390, 760, 'light'));
    results.push(await capture(port, 'panel-desktop-dark', 1280, 800, 'dark'));
    results.push(await capture(port, 'panel-empty-hint', 1280, 640, 'light', 'empty'));
    server.close();
    if (results.some(r => !r)) process.exitCode = 1;
    console.log(`saved to ${OUT}`);
})();