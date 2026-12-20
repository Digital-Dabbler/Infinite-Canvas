/*
 * P5-B 隔离文字交互原型的纯函数/静态边界测试。
 * 不启动服务、不联网、不改生产文件。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const MODULE_PATH = path.join(ROOT, 'tests', 'p5', 'psd-text-prototype.js');
const prototype = require(MODULE_PATH);

function fakeDocument() {
  const appended = [];
  const removed = [];
  let lastTextarea = null;
  const doc = {
    appended,
    removed,
    commands: [],
    nextExecResult: true,
    nextExecThrows: false,
    _active: null,
    get activeElement() { return this._active; },
    get lastTextarea() { return lastTextarea; },
    createElement(tag) {
      const node = {
        tagName: tag.toUpperCase(),
        value: '',
        tabIndex: 0,
        style: {},
        attrs: {},
        setAttribute(name, value) { this.attrs[name] = value; },
        focus() { doc._active = node; },
        select() { this.selected = true; },
        setSelectionRange(a, b) {
          this.selectionStart = a;
          this.selectionEnd = b;
        },
        remove() {
          removed.push(node);
          if (doc._active === node) doc._active = null;
        },
      };
      lastTextarea = node;
      return node;
    },
    execCommand(command) {
      this.commands.push(command);
      if (this.nextExecThrows) throw new Error('exec unavailable');
      return this.nextExecResult;
    },
    body: {
      appendChild(node) { appended.push(node); },
    },
  };
  return doc;
}

test('原型文件存在且不依赖生产路径或危险 HTML 接口', () => {
  for (const name of ['psd-text-prototype.html', 'psd-text-prototype.css', 'psd-text-prototype.js']) {
    assert.ok(fs.existsSync(path.join(ROOT, 'tests', 'p5', name)), name);
  }
  const html = fs.readFileSync(path.join(ROOT, 'tests', 'p5', 'psd-text-prototype.html'), 'utf8');
  const js = fs.readFileSync(MODULE_PATH, 'utf8');
  const css = fs.readFileSync(path.join(ROOT, 'tests', 'p5', 'psd-text-prototype.css'), 'utf8');
  for (const forbidden of ['/static/js/', '/static/css/', 'smart-canvas.js', 'main.py', 'http://', 'https://']) {
    assert.ok(!html.includes(forbidden), `prototype HTML must not reference ${forbidden}`);
  }
  for (const forbidden of ['innerHTML', 'outerHTML', 'insertAdjacentHTML', 'document.write', 'eval(', 'fetch(', 'XMLHttpRequest', 'WebSocket']) {
    assert.ok(!js.includes(forbidden), `prototype JS must not use ${forbidden}`);
  }
  assert.match(js, /textContent/);
  assert.match(css, /white-space:\s*pre-wrap/);
  assert.match(css, /overflow-wrap:\s*anywhere/);
  assert.match(css, /prefers-reduced-motion/);
  for (const production of ['main.py', 'static/js/smart-canvas.js', 'static/smart-canvas.html']) {
    const source = fs.readFileSync(path.join(ROOT, production), 'utf8');
    assert.ok(!source.includes('psd-text-prototype'), production);
  }
});

test('normalizeEntries preserves exact strings, duplicates and safe ids only', () => {
  const source = [
    { id: 'a', text: '第一行\n  第二行  ', url: '/must/not/copy' },
    { id: 'b', text: '<img src=x onerror=alert(1)>' },
    { id: 'c', text: 'JACKPOT' },
    { id: 'd', text: 'JACKPOT' },
    { id: 'bad id', text: 'reject' },
    { id: 'bad', text: 42 },
    { id: 'empty', text: '' },
  ];
  const snapshot = JSON.stringify(source);
  const entries = prototype.normalizeEntries(source);
  assert.deepEqual(entries, [
    { id: 'a', text: '第一行\n  第二行  ' },
    { id: 'b', text: '<img src=x onerror=alert(1)>' },
    { id: 'c', text: 'JACKPOT' },
    { id: 'd', text: 'JACKPOT' },
  ]);
  assert.equal(JSON.stringify(source), snapshot);
  assert.deepEqual(prototype.normalizeEntries(null), []);
  const dupIds = prototype.normalizeEntries([{ id: 'x', text: '1' }, { id: 'x', text: '2' }]);
  assert.deepEqual(dupIds.map(e => e.text), ['1']);
  assert.equal(prototype.SYNTHETIC_ENTRIES.length, 5);
});

test('copyTextWithFallback uses secure clipboard with exact text and no temp textarea', async () => {
  const doc = fakeDocument();
  let captured = null;
  const result = await prototype.copyTextWithFallback('  第一行\n<b>原样</b>  ', {
    isSecureContext: true,
    navigator: { clipboard: { writeText: async text => { captured = text; } } },
    document: doc,
  });
  assert.deepEqual(result, { ok: true, method: 'clipboard' });
  assert.equal(captured, '  第一行\n<b>原样</b>  ');
  assert.equal(doc.appended.length, 0);
});

test('copyTextWithFallback falls back to execCommand and always removes temp textarea', async () => {
  const doc = fakeDocument();
  let rejected = 0;
  const result = await prototype.copyTextWithFallback('JACKPOT\n0007', {
    isSecureContext: true,
    navigator: { clipboard: { writeText: async () => { rejected += 1; throw new Error('denied'); } } },
    document: doc,
  });
  assert.equal(rejected, 1);
  assert.deepEqual(result, { ok: true, method: 'execCommand' });
  assert.equal(doc.lastTextarea.value, 'JACKPOT\n0007');
  assert.equal(doc.lastTextarea.attrs.readonly, '');
  assert.equal(doc.lastTextarea.selectionStart, 0);
  assert.equal(doc.lastTextarea.selectionEnd, 'JACKPOT\n0007'.length);
  assert.deepEqual(doc.commands, ['copy']);
  assert.equal(doc.appended.length, 1);
  assert.equal(doc.removed.length, 1);
  assert.equal(doc.activeElement, null);
});

test('copyTextWithFallback reports failure without success and still cleans up', async () => {
  const doc = fakeDocument();
  doc.nextExecResult = false;
  const result = await prototype.copyTextWithFallback('不可自动复制', {
    isSecureContext: true,
    navigator: { clipboard: { writeText: async () => { throw new Error('denied'); } } },
    document: doc,
  });
  assert.deepEqual(result, { ok: false, method: null, attempts: ['clipboard', 'execCommand'] });
  assert.equal(doc.removed.length, 1);
  assert.equal(doc.activeElement, null);
});

test('insecure context skips clipboard and handles execCommand exception safely', async () => {
  const doc = fakeDocument();
  doc.nextExecThrows = true;
  let clipboardCalled = false;
  const result = await prototype.copyTextWithFallback('文本', {
    isSecureContext: false,
    navigator: { clipboard: { writeText: async () => { clipboardCalled = true; } } },
    document: doc,
  });
  assert.equal(clipboardCalled, false);
  assert.deepEqual(result, { ok: false, method: null, attempts: ['clipboard_unavailable', 'execCommand'] });
  assert.equal(doc.removed.length, 1);
});
